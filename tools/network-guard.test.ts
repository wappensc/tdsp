import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  destinationOf,
  isLoopbackHost,
  isNetworkGuardInstalled,
  listenTargetOf,
} from "./network-guard.ts";

/**
 * The runtime layer of the network-egress policy. The guard is installed for every test file in
 * this repository by `tools/vitest-setup.ts`, so these tests run *inside*
 * it — which is the point: they assert the real, installed behaviour
 * rather than a re-instantiated copy.
 *
 * The connection attempts below deliberately target documentation and
 * test-net addresses (RFC 5737 / RFC 2606). None of them can succeed, and
 * the guard is expected to refuse them long before that matters.
 */
describe("the guard is actually installed in this worker", () => {
  it("is installed", () => {
    expect(isNetworkGuardInstalled()).toBe(true);
  });
});

describe("it refuses a non-loopback destination, whichever API is used", () => {
  it("blocks global fetch, which is undici, not our code", async () => {
    await expect(fetch("http://192.0.2.1:81/")).rejects.toThrow(/opens no external/);
  });

  it("blocks node:http, the path a third-party library is most likely to take", async () => {
    const { request } = await import("node:http");
    expect(() => request("http://198.51.100.7:80/").end()).toThrow(/Blocked a connection/);
  });

  it("blocks node:tls, which builds on the same socket underneath", async () => {
    const { connect } = await import("node:tls");
    expect(() => connect({ host: "203.0.113.9", port: 443 })).toThrow(/Blocked a connection/);
  });

  it("blocks a raw node:net socket", async () => {
    const { Socket } = await import("node:net");
    expect(() => new Socket().connect({ host: "192.0.2.55", port: 1234 })).toThrow(
      /Blocked a connection/,
    );
  });

  it("blocks the node:net module factory", async () => {
    const net = (await import("node:net")).default;
    expect(() => net.connect({ host: "192.0.2.55", port: 1234 })).toThrow(/Blocked a connection/);
  });

  /**
   * An ESM named import of a builtin (`import { connect } from "node:net"`) is bound to a
   * copy of the module's exports, not to the object the guard patches. The guard calls
   * `syncBuiltinESMExports()` (`node:module`) so that those copies take the patched
   * functions too.
   */
  it("blocks a function bound by an ESM named import", async () => {
    const { connect } = await import("node:net");
    expect(() => connect({ host: "192.0.2.55", port: 1234 })).toThrow(/Blocked a connection/);
  });

  it("blocks a hostname, before any DNS lookup happens", async () => {
    await expect(fetch("http://example.invalid/")).rejects.toThrow(/Blocked a connection/);
  });

  it("names the destination it refused, so the failure is diagnosable", async () => {
    await expect(fetch("http://192.0.2.1:81/")).rejects.toThrow(/192\.0\.2\.1:81/);
  });
});

/**
 * A DNS query sends the name it asks for to a resolver: egress even when nothing connects
 * afterwards. `example.invalid` (RFC 2606) cannot resolve, and the guard refuses it before
 * any query leaves.
 */
describe("it refuses a DNS query for a name that is not loopback, on every surface", () => {
  it("blocks dns.lookup", async () => {
    const dns = (await import("node:dns")).default;
    expect(() => dns.lookup("example.invalid", () => {})).toThrow(
      /Blocked a DNS query for example\.invalid/,
    );
  });

  it("blocks dns.lookup bound by an ESM named import", async () => {
    const { lookup } = await import("node:dns");
    expect(() => lookup("example.invalid", () => {})).toThrow(/Blocked a DNS query/);
  });

  it("blocks the module-level resolve functions, which a default resolver binds", async () => {
    const dns = (await import("node:dns")).default;
    expect(() => dns.resolve4("example.invalid", () => {})).toThrow(/Blocked a DNS query/);
    expect(() => dns.resolveTxt("example.invalid", () => {})).toThrow(/Blocked a DNS query/);
  });

  it("blocks a Resolver of its own", async () => {
    const dns = (await import("node:dns")).default;
    expect(() => new dns.Resolver().resolve6("example.invalid", () => {})).toThrow(
      /Blocked a DNS query/,
    );
  });

  it("blocks dns/promises with a rejected promise, as it reports every failure", async () => {
    const dnsPromises = await import("node:dns/promises");
    await expect(dnsPromises.lookup("example.invalid")).rejects.toThrow(/Blocked a DNS query/);
    await expect(dnsPromises.resolveMx("example.invalid")).rejects.toThrow(/Blocked a DNS query/);
    await expect(new dnsPromises.Resolver().resolve4("example.invalid")).rejects.toThrow(
      /Blocked a DNS query/,
    );
  });

  it("blocks a reverse lookup of an address that is not loopback", async () => {
    const dns = (await import("node:dns")).default;
    expect(() => dns.reverse("192.0.2.1", () => {})).toThrow(
      /Blocked a DNS query for 192\.0\.2\.1/,
    );
    expect(() => dns.lookupService("192.0.2.1", 80, () => {})).toThrow(/Blocked a DNS query/);
  });

  /**
   * Matched by name, so a query function a later Node adds is wrapped too. Listed here are
   * the functions that only configure a resolver; every other function must be guarded.
   */
  it("wraps every query function node:dns has", async () => {
    const dns = (await import("node:dns")).default;
    const configuring = new Set([
      "Resolver",
      "getServers",
      "setServers",
      "getDefaultResultOrder",
      "setDefaultResultOrder",
    ]);
    const surfaces: Array<[string, object]> = [
      ["dns", dns],
      ["dns.promises", dns.promises],
      ["dns.Resolver.prototype", dns.Resolver.prototype],
      ["dns.promises.Resolver.prototype", dns.promises.Resolver.prototype],
    ];
    const unguarded = surfaces.flatMap(([label, surface]) =>
      Object.getOwnPropertyNames(surface)
        .filter((name) => name !== "constructor" && !configuring.has(name))
        .filter((name) => {
          const value = (surface as Record<string, unknown>)[name];
          return typeof value === "function" && value.name !== "guardedQuery";
        })
        .map((name) => `${label}.${name}`),
    );
    expect(unguarded).toEqual([]);
  });
});

describe("it refuses UDP, whatever the destination", () => {
  it("blocks a datagram to an external host", async () => {
    const dgram = await import("node:dgram");
    const socket = dgram.createSocket("udp4");
    try {
      expect(() => socket.send("x", 53, "192.0.2.1")).toThrow(
        /Blocked a UDP datagram to 192\.0\.2\.1:53/,
      );
    } finally {
      socket.close();
    }
  });

  it("blocks a datagram to loopback as well, since nothing here sends one", async () => {
    const dgram = await import("node:dgram");
    const socket = dgram.createSocket("udp4");
    try {
      expect(() => socket.send(Buffer.from("x"), 0, 1, 9, "127.0.0.1")).toThrow(
        /Blocked a UDP datagram/,
      );
    } finally {
      socket.close();
    }
  });

  it("blocks connect, after which send needs no address", async () => {
    const dgram = await import("node:dgram");
    const socket = dgram.createSocket("udp6");
    try {
      expect(() => socket.connect(53, "2001:db8::1")).toThrow(/Blocked a UDP datagram/);
    } finally {
      socket.close();
    }
  });
});

/**
 * A test server listens on loopback only. Without a host, Node binds every interface: the
 * server is reachable from the network the machine is on, and on macOS it can take a port
 * another process holds on 127.0.0.1, whose answers a fetch to 127.0.0.1 then receives.
 */
describe("it refuses a listener that is not on loopback, whichever server listens", () => {
  it("blocks a node:http server without a host", () => {
    expect(() => createServer().listen(0)).toThrow(/Blocked a listener on every interface/);
  });

  it("blocks a node:http server whose callback stands where the host would", () => {
    expect(() => createServer().listen(0, () => undefined)).toThrow(/Blocked a listener/);
  });

  it("blocks listen() with no argument at all, which takes a random port everywhere", () => {
    expect(() => createServer().listen()).toThrow(/Blocked a listener/);
  });

  it("blocks the any-addresses of both families", () => {
    expect(() => createServer().listen(0, "0.0.0.0")).toThrow(/Blocked a listener on 0\.0\.0\.0/);
    expect(() => createServer().listen(0, "::")).toThrow(/Blocked a listener on ::/);
  });

  it("blocks an address that is not loopback", () => {
    expect(() => createServer().listen(0, "192.0.2.1")).toThrow(
      /Blocked a listener on 192\.0\.2\.1/,
    );
  });

  it("blocks a node:net server, with an options object", async () => {
    const net = (await import("node:net")).default;
    expect(() => net.createServer().listen({ port: 0 })).toThrow(/Blocked a listener/);
  });

  it("blocks a node:net server bound by an ESM named import", async () => {
    const { createServer: createNetServer } = await import("node:net");
    expect(() => createNetServer().listen(0)).toThrow(/Blocked a listener/);
  });

  it("blocks a node:tls server, which builds on net.Server", async () => {
    const { createServer: createTlsServer } = await import("node:tls");
    expect(() => createTlsServer().listen(0)).toThrow(/Blocked a listener/);
  });

  it("blocks a node:https server", async () => {
    const { createServer: createHttpsServer } = await import("node:https");
    expect(() => createHttpsServer().listen(0)).toThrow(/Blocked a listener/);
  });

  it("blocks a node:http2 server", async () => {
    const { createServer: createHttp2Server } = await import("node:http2");
    expect(() => createHttp2Server().listen(0)).toThrow(/Blocked a listener/);
  });

  it("blocks an inherited file descriptor, whose address it cannot read", () => {
    expect(() => createServer().listen({ fd: 99 })).toThrow(/Blocked a listener on an inherited/);
  });
});

describe("it lets real loopback work, or the whole suite would fail", () => {
  it("allows a genuine loopback round trip", async () => {
    const server = createServer((_request, response) => response.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      await expect(response.text()).resolves.toBe("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("allows a DNS lookup of localhost and of an address, which asks no resolver", async () => {
    const dnsPromises = await import("node:dns/promises");
    await expect(dnsPromises.lookup("localhost")).resolves.toBeDefined();
    await expect(dnsPromises.lookup("192.0.2.1")).resolves.toEqual({
      address: "192.0.2.1",
      family: 4,
    });
  });

  it("allows binding a UDP socket, which sends nothing", async () => {
    const dgram = await import("node:dgram");
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => socket.close(resolve));
  });

  it("allows a listener on 127.0.0.1, in both spellings", async () => {
    for (const listen of [
      (server: ReturnType<typeof createServer>, resolve: () => void) =>
        server.listen(0, "127.0.0.1", resolve),
      (server: ReturnType<typeof createServer>, resolve: () => void) =>
        server.listen({ port: 0, host: "127.0.0.1" }, resolve),
    ]) {
      const server = createServer();
      await new Promise<void>((resolve) => listen(server, resolve));
      expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /**
   * bridges/signal-bridge's tests stand in for signal-cli's daemon on a Unix domain socket,
   * which no network reaches.
   */
  it("allows a listener on a Unix socket path", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = mkdtempSync(join(tmpdir(), "guard-"));
    const server = createServer();
    try {
      await new Promise<void>((resolve) => server.listen(join(directory, "s.sock"), resolve));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("allows localhost, which resolves to ::1 first on some hosts", async () => {
    const server = createServer((_request, response) => response.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(fetch(`http://localhost:${port}/`).then((r) => r.text())).resolves.toBe("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("destinationOf covers every signature Node accepts", () => {
  it("reads an options object", () => {
    expect(destinationOf([{ host: "10.0.0.1", port: 80 }])).toEqual({
      kind: "tcp",
      target: "10.0.0.1",
      port: 80,
    });
  });

  it("defaults a missing host to localhost, as Node does", () => {
    expect(destinationOf([{ port: 80 }])).toEqual({ kind: "tcp", target: "localhost", port: 80 });
  });

  it("reads the (port, host) form", () => {
    expect(destinationOf([8788, "127.0.0.1"])).toEqual({
      kind: "tcp",
      target: "127.0.0.1",
      port: 8788,
    });
  });

  /**
   * bridges/signal-bridge talks to signal-cli over a Unix domain socket. A
   * filesystem path is not a network destination and must never be
   * refused.
   */
  it("recognises a Unix socket path, in both spellings", () => {
    expect(destinationOf(["/tmp/bridge.sock"])).toEqual({
      kind: "unix",
      target: "/tmp/bridge.sock",
    });
    expect(destinationOf([{ path: "/tmp/bridge.sock" }])).toEqual({
      kind: "unix",
      target: "/tmp/bridge.sock",
    });
  });
});

describe("listenTargetOf covers every signature Node accepts", () => {
  it("reads the ([port[, host]][, callback]) form, a numeric string as a port", () => {
    expect(listenTargetOf([0, "127.0.0.1", 511, () => undefined])).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 0,
    });
    expect(listenTargetOf(["8080", "::1"])).toEqual({ kind: "tcp", host: "::1", port: 8080 });
  });

  it("has no host when none is given, which Node binds to every interface", () => {
    expect(listenTargetOf([])).toEqual({ kind: "tcp" });
    expect(listenTargetOf([() => undefined])).toEqual({ kind: "tcp" });
    expect(listenTargetOf([0, () => undefined])).toEqual({ kind: "tcp", port: 0 });
    expect(listenTargetOf([0, ""])).toEqual({ kind: "tcp", port: 0 });
  });

  it("reads an options object", () => {
    expect(listenTargetOf([{ port: 0, host: "127.0.0.1" }])).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 0,
    });
    expect(listenTargetOf([{ port: 0 }])).toEqual({ kind: "tcp", port: 0 });
    expect(listenTargetOf([{}])).toEqual({ kind: "tcp" });
  });

  it("recognises a Unix socket path, in both spellings", () => {
    expect(listenTargetOf(["/tmp/s.sock"])).toEqual({ kind: "unix", path: "/tmp/s.sock" });
    expect(listenTargetOf([{ path: "/tmp/s.sock" }])).toEqual({
      kind: "unix",
      path: "/tmp/s.sock",
    });
  });

  it("takes an inherited descriptor or handle for what it is", () => {
    expect(listenTargetOf([{ fd: 3 }])).toEqual({ kind: "handle" });
    expect(listenTargetOf([{ handle: {} }])).toEqual({ kind: "handle" });
  });
});

describe("isLoopbackHost", () => {
  it.each(["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]"])(
    "accepts %s",
    (host) => expect(isLoopbackHost(host)).toBe(true),
  );

  it.each(["192.168.1.1", "10.0.0.1", "0.0.0.0", "evil.tld", "localhost.evil.tld", "128.0.0.1"])(
    "refuses %s",
    (host) => expect(isLoopbackHost(host)).toBe(false),
  );
});
