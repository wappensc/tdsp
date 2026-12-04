import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { destinationOf, isLoopbackHost, isNetworkGuardInstalled } from "./network-guard.ts";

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
