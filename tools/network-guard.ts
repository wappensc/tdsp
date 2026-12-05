/**
 * network-policy: loopback — Zone A (docs/network-policy.md). This module patches
 * `node:net`, `node:dns` and `node:dgram` precisely so it can *refuse* connections,
 * listeners, queries and datagrams; it opens none.
 */
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

/**
 * The runtime layer of the network-egress policy (docs/network-policy.md),
 * installed into every Vitest worker via
 * `setupFiles`. Refuses any connection to a non-loopback destination, and
 * any listener on an address other than loopback, loudly, at the moment
 * it is attempted.
 *
 * **Why `node:net` and not just `fetch`.** Wrapping `fetch` alone would
 * only catch callers that use `fetch` — a third-party library reaching
 * for `node:http`, a raw socket, or its own bundled client walks straight
 * past it, and third-party code is the whole reason this layer exists.
 * `node:http`, `node:tls` and `node:http2` all construct a `net.Socket`
 * underneath, so guarding that class covers them together. Why `fetch` is
 * *also* wrapped despite that is an experimental finding, not a belt-and-
 * braces preference — see `installNetworkGuard` below.
 *
 * **What it cannot see**: a native module that opens a socket through
 * its own runtime rather than Node's — the Rust N-API crypto binding is
 * exactly that shape. No JavaScript guard can cover it; that is what the
 * OS-level egress-blocked CI job is for (`network-isolation` in ci.yml).
 */

export interface Destination {
  readonly kind: "unix" | "tcp" | "udp" | "dns" | "listen";
  /** A filesystem path for a Unix socket, a host for TCP or UDP, or the name a DNS query asks for. */
  readonly target: string;
  readonly port?: number;
}

/**
 * Works out where a `Socket.prototype.connect` call is headed, across all
 * three signatures Node accepts: `(options)`, `(path)`, and
 * `(port[, host])`.
 */
export function destinationOf(args: readonly unknown[]): Destination {
  const first = args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof options.path === "string") {
      return { kind: "unix", target: options.path };
    }
    return {
      kind: "tcp",
      // Node defaults a missing host to localhost.
      target:
        typeof options.host === "string" && options.host.length > 0 ? options.host : "localhost",
      port: Number(options.port),
    };
  }
  if (typeof first === "string") {
    // The `(path)` form — a Unix domain socket, never a network address.
    return { kind: "unix", target: first };
  }
  const host = typeof args[1] === "string" && args[1].length > 0 ? args[1] : "localhost";
  return { kind: "tcp", target: host, port: Number(first) };
}

/**
 * Deliberately stricter than a DNS resolution would be: a *hostname* that
 * happens to resolve to 127.0.0.1 is still refused, because the guard
 * decides before any lookup and a name is not a promise about where it
 * points. Nothing in this repository connects by such a name.
 *
 * Deliberately its own copy, not `@tdsp/loopback`'s `isLoopbackHost`
 * (which accepts and refuses the same hosts): this guard is one of the network
 * policy's independent enforcement layers (docs/network-policy.md), there to
 * catch the shipped code — and a
 * layer that imported the shipped code's own check would weaken with it.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!ipv4) {
    return false;
  }
  const octets = ipv4.slice(1, 5).map(Number);
  return octets.every((octet) => octet <= 255) && octets[0] === 127;
}

const BLOCKED: Record<Destination["kind"], string> = {
  unix: "a connection to",
  tcp: "a connection to",
  udp: "a UDP datagram to",
  dns: "a DNS query for",
  listen: "a listener on",
};

/**
 * Where a `Server.prototype.listen` call binds, across the signatures Node accepts:
 * `(options)`, `(path)`, `(handle)` and `([port[, host[, backlog]]][, callback])`. A TCP
 * listen without a host has no `host`: Node then binds every interface (`::`, or `0.0.0.0`
 * without IPv6), not loopback.
 */
export interface ListenTarget {
  readonly kind: "unix" | "tcp" | "handle";
  /** The path of a Unix domain socket or Windows pipe. */
  readonly path?: string;
  readonly host?: string;
  readonly port?: number;
}

export function listenTargetOf(args: readonly unknown[]): ListenTarget {
  const first = args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof options.path === "string") {
      return { kind: "unix", path: options.path };
    }
    if (!("port" in options) && !("host" in options)) {
      // An inherited handle or file descriptor (`{ fd }`, `{ handle }`, a server's handle):
      // bound to whatever its owner chose, which the guard cannot read.
      return Object.keys(options).length === 0 ? { kind: "tcp" } : { kind: "handle" };
    }
    return {
      kind: "tcp",
      ...(typeof options.host === "string" && options.host.length > 0
        ? { host: options.host }
        : {}),
      ...(options.port === undefined ? {} : { port: Number(options.port) }),
    };
  }
  // Node takes a string that is not a number for a pipe path, a numeric one for a port.
  if (typeof first === "string" && !(Number(first) >= 0)) {
    return { kind: "unix", path: first };
  }
  const port = typeof first === "number" || typeof first === "string" ? Number(first) : undefined;
  const host = typeof args[1] === "string" && args[1].length > 0 ? args[1] : undefined;
  return {
    kind: "tcp",
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
  };
}

/**
 * A test server listens on loopback (docs/network-policy.md, Zone A). Without a host it
 * would listen on every interface: reachable from the network the machine is on, and on
 * macOS able to take a port another process holds on 127.0.0.1, whose answers a `fetch` to
 * 127.0.0.1 then receives. An inherited handle is refused too: nothing here listens on one,
 * and the guard cannot tell where it is bound.
 */
function refuseIfNotLoopbackListener(target: ListenTarget): void {
  if (target.kind === "unix") {
    return;
  }
  if (target.kind === "handle") {
    throw new NetworkEgressViolation({ kind: "listen", target: "an inherited handle" });
  }
  if (target.host === undefined || !isLoopbackHost(target.host)) {
    throw new NetworkEgressViolation({
      kind: "listen",
      target: target.host ?? "every interface (no host given)",
      ...(target.port ? { port: target.port } : {}),
    });
  }
}

export class NetworkEgressViolation extends Error {
  constructor(destination: Destination) {
    super(
      `Blocked ${BLOCKED[destination.kind]} ${destination.target}${
        destination.port ? `:${destination.port}` : ""
      } — this project opens no external network connection. ` +
        "If this is a genuine local endpoint, it must be a loopback address; if a dependency did " +
        "this, that dependency is the problem. See docs/network-policy.md.",
    );
    this.name = "NetworkEgressViolation";
  }
}

let installed = false;

function refuseIfExternal(destination: Destination): void {
  if (destination.kind === "tcp" && !isLoopbackHost(destination.target)) {
    throw new NetworkEgressViolation(destination);
  }
}

/**
 * Idempotent, so a stray second call from a test cannot double-wrap.
 *
 * **Several choke points, not one — established by experiment, not by
 * design taste.** Patching `net.Socket.prototype.connect` alone is enough
 * under plain `node` (a probe there showed a global `fetch()` passing
 * straight through it), but *not* under Vitest, where it catches
 * `new Socket().connect()` and misses both `net.connect()` and `fetch()`.
 * Test-realm and host-realm module instances compare equal and the
 * prototype is visibly patched in both, yet Node's own internals still
 * reach an unpatched path. Rather than reason about which realm owns
 * undici, this wraps every entry point our code and its dependencies can
 * realistically take, and `network-guard.test.ts` asserts each one
 * individually — so a future Node or Vitest change that moves the
 * boundary again shows up as a failing test naming the exact path that
 * regressed, instead of a guard that quietly stops guarding.
 */
export function installNetworkGuard(): void {
  if (installed) {
    return;
  }
  installed = true;

  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    refuseIfExternal(destinationOf(args));
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  // The module-level factories, which do not always route through the
  // prototype above.
  for (const name of ["connect", "createConnection"] as const) {
    const original = net[name] as (...a: unknown[]) => net.Socket;
    (net as unknown as Record<string, unknown>)[name] = function guardedFactory(
      ...args: unknown[]
    ): net.Socket {
      refuseIfExternal(destinationOf(args));
      return original.apply(net, args);
    };
  }

  // `fetch` is undici, which reaches the network through internals the
  // patches above do not reliably cover. It is also the single most
  // common way anything in this repository talks to anything.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input);
    let host: string;
    let port: number | undefined;
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      port = parsed.port ? Number(parsed.port) : undefined;
    } catch {
      // A relative URL has no host to reach; let the platform reject it.
      return originalFetch(input, init);
    }
    if (!isLoopbackHost(host)) {
      // A *rejected promise*, not a synchronous throw: real `fetch` never
      // throws synchronously, and callers (the adapters, and applications
      // built on them) are written against that contract with
      // `.catch()` handlers that a sync throw would walk straight past.
      return Promise.reject(new NetworkEgressViolation({ kind: "tcp", target: host, port }));
    }
    return originalFetch(input, init);
  } as typeof fetch;

  // `node:http`, `node:https`, `node:tls` and `node:http2` servers inherit `listen` from
  // `net.Server`, so this one patch covers them all; `network-guard.test.ts` asserts each.
  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function guardedListen(
    this: net.Server,
    ...args: unknown[]
  ): net.Server {
    refuseIfNotLoopbackListener(listenTargetOf(args));
    return (originalListen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof net.Server.prototype.listen;

  installDnsAndUdpGuard();
  // An ESM named import of a builtin (`import { connect } from "node:net"`) holds a copy
  // of the export, made when the module was first imported, and keeps the unpatched
  // function. This updates every such copy to the patched one.
  syncBuiltinESMExports();
}

/**
 * The functions of `node:dns` that send a query: `lookup` through the system's resolver,
 * the others to the configured DNS servers. Matched by name, so a query function a later
 * Node adds is guarded too.
 */
const DNS_QUERY = /^(lookup|lookupService|reverse|resolve[A-Za-z0-9]*)$/;

/**
 * A lookup sends the name it asks for to a resolver, which is egress even when nothing
 * connects afterwards. A loopback name or address is allowed: the suite connects to
 * `localhost`. `lookup` of an address answers without a query.
 */
function refuseDnsQuery(method: string, args: readonly unknown[]): void {
  const name = args[0];
  if (typeof name !== "string") {
    return; // Node rejects it as an invalid argument.
  }
  if (method === "lookup" && net.isIP(name) !== 0) {
    return;
  }
  if (!isLoopbackHost(name)) {
    throw new NetworkEgressViolation({ kind: "dns", target: name });
  }
}

/**
 * Wraps each query function on `target`. A promise API reports a refusal as a rejected
 * promise, as it reports every other failure; a callback API throws, as it does for an
 * invalid argument.
 */
function guardDnsQueries(target: object, promises: boolean): void {
  const methods = target as Record<string, unknown>;
  for (const method of Object.getOwnPropertyNames(target)) {
    const original = methods[method];
    if (!DNS_QUERY.test(method) || typeof original !== "function") {
      continue;
    }
    methods[method] = function guardedQuery(this: unknown, ...args: unknown[]): unknown {
      if (promises) {
        try {
          refuseDnsQuery(method, args);
        } catch (error) {
          return Promise.reject(error);
        }
      } else {
        refuseDnsQuery(method, args);
      }
      return original.apply(this, args);
    };
  }
}

/**
 * UDP is refused whatever the destination, loopback included: nothing in this repository
 * sends a datagram, and reading a destination out of `send`'s six signatures would be a
 * guard that is easy to get wrong. `bind` alone sends nothing and stays allowed.
 */
function refuseUdp(args: readonly unknown[]): never {
  const target = args.find((arg): arg is string => typeof arg === "string") ?? "an unnamed host";
  const port = args.find((arg): arg is number => typeof arg === "number");
  throw new NetworkEgressViolation({ kind: "udp", target, port });
}

function installDnsAndUdpGuard(): void {
  // The module-level functions are bound to a default resolver, not the prototype's, so
  // each surface is wrapped on its own.
  guardDnsQueries(dns, false);
  guardDnsQueries(dns.Resolver.prototype, false);
  guardDnsQueries(dns.promises, true);
  guardDnsQueries(dns.promises.Resolver.prototype, true);

  for (const method of ["send", "connect"] as const) {
    (dgram.Socket.prototype as unknown as Record<string, unknown>)[method] = function guardedUdp(
      ...args: unknown[]
    ): never {
      // `send`'s first argument is the message, which may be a string too.
      refuseUdp(method === "send" ? args.slice(1) : args);
    };
  }
}

/** True once the guard is in place — used by the wiring meta-test. */
export function isNetworkGuardInstalled(): boolean {
  return installed;
}
