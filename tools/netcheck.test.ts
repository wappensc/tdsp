import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkPolicy,
  collectResolutionSettings,
  collectSourceFiles,
  collectWorkspace,
  type NetworkPolicy,
  type PackageKind,
  parseLockfile,
  readAnnotation,
  readLockfile,
  scanSource,
  type Workspace,
} from "./netcheck.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

/**
 * The static layer of the network-egress policy (docs/network-policy.md).
 * `credentials-gitignore.security.test.ts`'s discipline
 * applies here too: an invariant check is worth nothing unless it is
 * demonstrably able to *fail*, so most of what follows are violation
 * fixtures, not happy paths.
 */
describe("scanSource", () => {
  it("finds each network primitive that actually opens a connection", () => {
    const findings = scanSource(`
      import { createConnection } from "node:net";
      const a = await fetch("http://x");
      const b = new WebSocket("ws://x");
      const c = new RTCPeerConnection();
      navigator.sendBeacon("/x", "y");
      const d = require("node:http");
    `);
    const apis = new Set(findings.map((f) => f.api));
    expect(apis).toContain('import "node:net"');
    expect(apis).toContain("fetch");
    expect(apis).toContain("WebSocket");
    expect(apis).toContain("RTCPeerConnection");
    expect(apis).toContain("navigator.sendBeacon");
    expect(apis).toContain('require("node:http")');
  });

  /**
   * A third-party library that opens sockets entirely
   * inside its own code (never a raw `node:net`/`fetch` call in the
   * *importing* file's own AST) is invisible to this walk unless the
   * library itself is named in `FORBIDDEN_MODULES` — which is why
   * `imapflow`/`nodemailer`, which `bridges/email-bridge` uses, are named
   * there. `mailparser` is deliberately absent: it only parses an
   * already-fetched buffer, no network I/O of its own.
   */
  it("finds imapflow/nodemailer imports, but not mailparser", () => {
    const findings = scanSource(`
      import { ImapFlow } from "imapflow";
      import { createTransport } from "nodemailer";
      import { simpleParser } from "mailparser";
    `);
    const apis = new Set(findings.map((f) => f.api));
    expect(apis).toContain('import "imapflow"');
    expect(apis).toContain('import "nodemailer"');
    expect(apis).not.toContain('import "mailparser"');
  });

  it("reports the line a primitive is on", () => {
    const findings = scanSource('const x = 1;\nconst y = 2;\nawait fetch("http://x");');
    expect(findings).toEqual([{ line: 3, api: "fetch" }]);
  });

  it("catches an aliased global a call-only check would miss", () => {
    expect(scanSource("const f = fetch; f('http://x');")).toEqual([{ line: 1, api: "fetch" }]);
  });

  /**
   * The reason this is an AST walk and not a grep: this repository's own
   * doc comments discuss fetch() constantly, and a checker that flags
   * them trains reviewers to wave policy entries through.
   */
  it("ignores comments, strings, and property names that merely say fetch", () => {
    expect(
      scanSource(`
        // matrix-api.ts's fetch() is the sole transport.
        /** A thin fetch() wrapper — see WebSocket, which we never use. */
        const message = "call fetch() to reach the bridge";
        const config = { fetch: true, WebSocket: false };
        client.fetch("/x");
        this.WebSocket;
      `),
    ).toEqual([]);
  });

  it("ignores a type-only import, which creates no runtime capability", () => {
    expect(scanSource('import type { Server } from "node:http";')).toEqual([]);
    expect(scanSource('import { type Socket, type Server } from "node:net";')).toEqual([]);
  });

  it("still flags a mixed import that pulls in even one value binding", () => {
    expect(scanSource('import { type Socket, createConnection } from "node:net";')).toEqual([
      { line: 1, api: 'import "node:net"' },
    ]);
  });

  it("flags a side-effect-only import of a network module", () => {
    expect(scanSource('import "node:net";')).toEqual([{ line: 1, api: 'import "node:net"' }]);
  });
});

/**
 * Each form reaches the same primitive as one of the cases above, written so that a scan
 * looking only for the bare name or a static `import` walks past it.
 */
describe("scanSource — other ways to reach the same primitives", () => {
  it.each([
    ['globalThis.fetch("http://x");', "fetch"],
    ['window.fetch("http://x");', "fetch"],
    ['new self.WebSocket("ws://x");', "WebSocket"],
    ['global.fetch("http://x");', "fetch"],
    ['window.self.fetch("http://x");', "fetch"],
    ['(globalThis as any).fetch("http://x");', "fetch"],
    ['const g = globalThis;\ng.fetch("http://x");', "fetch"],
    ['globalThis["fetch"]("http://x");', "fetch"],
    ["window[`WebSocket`];", "WebSocket"],
    ['globalThis["window"].fetch("http://x");', "fetch"],
    ["const { fetch } = globalThis;", "fetch"],
    ['const { ["fetch"]: f } = window;', "fetch"],
  ])("finds a global reached through the global object: %s", (source, api) => {
    expect(scanSource(source).map((f) => f.api)).toEqual([api]);
  });

  it.each([
    ['await import("node:net");', 'import("node:net")'],
    ['createRequire(import.meta.url)("net");', 'require("net")'],
    ['module.createRequire(import.meta.url)("net");', 'require("net")'],
    ['const load = createRequire(import.meta.url);\nload("node:tls");', 'require("node:tls")'],
    ['import net = require("net");', 'require("net")'],
    ['export { connect } from "node:net";', 'export from "node:net"'],
    ['export * from "node:net";', 'export from "node:net"'],
    ['export * as net from "net";', 'export from "net"'],
  ])("finds a module loaded without a static import: %s", (source, api) => {
    expect(scanSource(source).map((f) => f.api)).toEqual([api]);
  });

  it.each(["node:dns", "dns", "node:dns/promises", "dns/promises", "undici", "ws/lib/websocket"])(
    "finds the module %s",
    (specifier) => {
      expect(scanSource(`import x from "${specifier}";`).map((f) => f.api)).toEqual([
        `import "${specifier}"`,
      ]);
    },
  );

  it.each([
    'window.navigator.sendBeacon("/x", "y");',
    'globalThis.navigator.sendBeacon("/x", "y");',
    'navigator["sendBeacon"]("/x", "y");',
  ])("finds sendBeacon reached through the global object: %s", (source) => {
    expect(scanSource(source).map((f) => f.api)).toEqual(["navigator.sendBeacon"]);
  });

  it.each([
    ['new Image().src = "http://x";', "Image"],
    ['new Audio("http://x");', "Audio"],
    ['new Worker("http://x/w.js");', "Worker"],
    ['new SharedWorker("http://x/w.js");', "SharedWorker"],
    ['new FontFace("n", "url(http://x)");', "FontFace"],
    ['importScripts("http://x/s.js");', "importScripts"],
    ['new WebTransport("https://x");', "WebTransport"],
    ["new webkitRTCPeerConnection();", "webkitRTCPeerConnection"],
  ])("finds a browser loader: %s", (source, api) => {
    expect(scanSource(source).map((f) => f.api)).toEqual([api]);
  });

  it.each([
    ['globalThis["fe" + "tch"]("http://x");', "globalThis[<computed>]"],
    ["window[name];", "window[<computed>]"],
    ["const { [name]: f } = globalThis;", "destructured <computed>"],
    ["await import(specifier);", "import(<computed>)"],
    ["require(specifier);", "require(<computed>)"],
    ["createRequire(import.meta.url)(specifier);", "require(<computed>)"],
  ])("marks a form no scan can read as unreadable: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it("still ignores what is no network primitive in the same forms", () => {
    expect(
      scanSource(`
        globalThis.crypto.getRandomValues(new Uint8Array(8));
        new URLSearchParams(window.location.search);
        globalThis["crypto"];
        const { crypto } = globalThis;
        await import("./local.js");
        export { x } from "./local.js";
        export type { Socket } from "node:net";
        import type net = require("node:net");
        require("node:fs");
        client.navigator.sendBeacon("/x");
      `),
    ).toEqual([]);
  });

  it("does not take a module whose name only begins like a network module for one", () => {
    expect(scanSource('import x from "netmask"; import y from "dnsimple";')).toEqual([]);
  });
});

describe("scanSource — builtins, loaders and code from a string", () => {
  it.each([
    ['process.getBuiltinModule("node:net");', 'getBuiltinModule("node:net")'],
    ['globalThis.process.getBuiltinModule("tls");', 'getBuiltinModule("tls")'],
    [
      'const { getBuiltinModule } = process;\ngetBuiltinModule("http");',
      'getBuiltinModule("http")',
    ],
  ])("finds a builtin loaded with getBuiltinModule: %s", (source, api) => {
    expect(scanSource(source).map((f) => f.api)).toEqual([api]);
  });

  it("marks getBuiltinModule with a computed name as unreadable", () => {
    expect(scanSource("process.getBuiltinModule(name);")).toEqual([
      { line: 1, api: "getBuiltinModule(<computed>)", unreadable: true },
    ]);
  });

  /**
   * A builtin counts as able to reach the network unless it is known not to, so one a
   * later Node adds is a finding until someone reads it.
   */
  it.each([
    "_http_client",
    "_http_agent",
    "node:_tls_wrap",
    "inspector",
    "node:inspector/promises",
    "repl",
    "node:not-yet-a-builtin",
  ])("finds the builtin %s, which is not known to be network-free", (specifier) => {
    expect(scanSource(`import x from "${specifier}";`).map((f) => f.api)).toEqual([
      `import "${specifier}"`,
    ]);
  });

  it.each([
    "node:fs",
    "fs/promises",
    "node:path",
    "node:crypto",
    "node:url",
    "node:os",
    "node:child_process",
    "node:worker_threads",
    "node:module",
    "assert/strict",
  ])("lets the network-free builtin %s pass", (specifier) => {
    expect(scanSource(`import x from "${specifier}";`)).toEqual([]);
  });

  it("finds a module loaded from a server", () => {
    expect(scanSource('await import("https://example.com/m.js");').map((f) => f.api)).toEqual([
      'import("https://example.com/m.js")',
    ]);
  });

  it.each([
    ['eval("fetch(u)");', "eval"],
    ['globalThis.eval("fetch(u)");', "eval"],
    ['new Function("return fetch")();', "Function"],
    ['Function("return fetch")();', "Function"],
    ['window["Function"]("return fetch")();', "Function"],
    ["const run = eval;", "eval"],
  ])("marks code run from a string as unreadable: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it.each([
    ['import vm from "node:vm";', 'import "node:vm"'],
    ['const vm = require("vm");', 'require("vm")'],
    ['await import("data:text/javascript,fetch(u)");', 'import("data:text/javascript,fetch(u)")'],
    ['import "blob:https://example.com/1";', 'import "blob:https://example.com/1"'],
  ])("marks a module that runs code no scan reads as unreadable: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it.each([
    ['import { createRequire as cr } from "node:module";\ncr(import.meta.url)("net");', 2],
    [
      'import { createRequire as cr } from "node:module";\nconst load = cr(import.meta.url);\nload("net");',
      3,
    ],
    ['const { createRequire: cr } = module;\ncr(import.meta.url)("net");', 2],
    ['module.require("net");', 1],
  ])("finds require under another name: %s", (source, line) => {
    expect(scanSource(source)).toEqual([{ line, api: 'require("net")' }]);
  });

  /**
   * Bundled libraries tell a function from a value this way; a comparison runs no code.
   * The minified lines are as they stand in a web bundle of an application built on TDSP.
   */
  it.each([
    "let r=e.constructor===Function&&e.length<=this.len;",
    "n.length===1&&n[0]?.constructor===Function&&(n=n[0]());",
    'i instanceof Function?i=i.bind(e):r=="handleDOMEvents";',
    "if (globalThis.eval !== undefined) {}",
    "if (x instanceof (Function)) {}",
  ])("lets a comparison with eval or Function pass: %s", (source) => {
    expect(scanSource(source)).toEqual([]);
  });

  /**
   * Loose equality converts an object operand and calls its `valueOf` with it as `this`;
   * `instanceof` hands its left operand to the right one's `Symbol.hasInstance`. Either
   * gives the Function constructor to code the scan does not follow.
   */
  it.each([
    ["if (x == (Function)) {}", "Function"],
    ["if (Function == 1) {}", "Function"],
    ["if (Function != x) {}", "Function"],
    ["if (eval != null) {}", "eval"],
    ["if (Function instanceof X) {}", "Function"],
  ])("keeps a comparison that runs code unreadable: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it("still marks Function as unreadable where its result is used, next to a comparison", () => {
    expect(scanSource("const ok = Function('return 1')() === 1;")).toEqual([
      { line: 1, api: "Function", unreadable: true },
    ]);
  });

  it("does not take the type Function for code run from a string", () => {
    expect(scanSource("let callback: Function | undefined;")).toEqual([]);
  });
});

/** Further forms of the same kind; what stays unseen is in docs/network-policy.md. */
describe("scanSource — the global object and loaders, further forms", () => {
  it.each([
    ['Reflect.get(globalThis, "fetch")("http://x");', "fetch"],
    ['Object.getOwnPropertyDescriptor(window, "WebSocket");', "WebSocket"],
    ['Reflect.getOwnPropertyDescriptor(self, "eval");', "eval"],
    ["const { window: { fetch } } = globalThis;", "fetch"],
    ["const { top: { fetch } } = window;", "fetch"],
    ["function f({ fetch } = globalThis) {}", "fetch"],
    ['window.top.fetch("http://x");', "fetch"],
    ['window.parent.fetch("http://x");', "fetch"],
    ["window.frames.WebSocket;", "WebSocket"],
    ['window.opener.fetch("http://x");', "fetch"],
    ['document.defaultView.fetch("http://x");', "fetch"],
    ['frame.contentWindow.fetch("http://x");', "fetch"],
  ])("finds a global reached another way: %s", (source, api) => {
    expect(scanSource(source).map((f) => f.api)).toEqual([api]);
  });

  it.each([
    'const n = navigator;\nn.sendBeacon("/x", "y");',
    'const n = window.navigator;\nn.sendBeacon("/x", "y");',
    "const { navigator: { sendBeacon } } = globalThis;",
    "const { sendBeacon } = navigator;",
    'Reflect.get(navigator, "sendBeacon");',
  ])("finds sendBeacon reached another way: %s", (source) => {
    expect(scanSource(source).map((f) => f.api)).toEqual(["navigator.sendBeacon"]);
  });

  it.each([
    ['process.binding("tcp_wrap");', "process.binding"],
    ['process._linkedBinding("x");', "process._linkedBinding"],
    ["process.dlopen(module, path);", "process.dlopen"],
    ['globalThis.process.binding("udp_wrap");', "globalThis.process.binding"],
    ['Module._load("net");', "Module._load"],
    ["const load = Module._load;", "Module._load"],
  ])("refuses a loader below net and dgram: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it.each([
    ["const g = process.getBuiltinModule;", "process.getBuiltinModule as a value"],
    ["const r = require;", "require as a value"],
    ["run(require);", "require as a value"],
    ["const options = { require };", "require as a value"],
    ['require.call(null, "net");', "require as a value"],
    ["const c = module.createRequire;", "module.createRequire as a value"],
  ])("marks a loader passed on as unreadable: %s", (source, api) => {
    expect(scanSource(source)).toEqual([{ line: 1, api, unreadable: true }]);
  });

  it.each([
    ['(function () {}).constructor("return fetch")();', ".constructor(…)"],
    ['new (async () => {}).constructor("return fetch");', ".constructor(…)"],
    ['Object.getPrototypeOf(function* () {}).constructor("x");', ".constructor(…)"],
    [
      '(function () { return this.constructor("return fetch")(); }).call(() => {});',
      ".constructor(…)",
    ],
    [
      '(function () { return new this.constructor("return fetch")(); }).call(f);',
      ".constructor(…)",
    ],
    ['const o = { m() { return new this.constructor("x"); } };', ".constructor(…)"],
    ['class C { m() { return this.constructor("x"); } }', ".constructor(…)"],
    ['class A { static f = new this.constructor("return fetch")(); }', ".constructor(…)"],
    ['class A { static f = () => new this.constructor("x"); }', ".constructor(…)"],
    ['class B { static { new this.constructor("return fetch")()(); } }', ".constructor(…)"],
    [
      'class C { static m() { return new this.constructor("return fetch")(); } }',
      ".constructor(…)",
    ],
    ['class D { static get g() { return new this.constructor("x"); } }', ".constructor(…)"],
    ["class E { [new this.constructor(\"return 'k'\")()] = 1; }", ".constructor(…)"],
    ["class F { [new this.constructor(\"return 'm'\")()]() {} }", ".constructor(…)"],
    ['class G { @log(new this.constructor("x")) m() {} }', ".constructor(…)"],
    ['class H { [(() => new this.constructor("x"))()] = 1; }', ".constructor(…)"],
    [
      'class C { m() { return function () { return new this.constructor("x"); }; } }',
      ".constructor(…)",
    ],
    ['new Worker("w.js", { eval: true });', "Worker with eval"],
    ['setTimeout("fetch(u)", 10);', "setTimeout(<string>)"],
    ["window.setInterval(`fetch(u)`, 10);", "window.setInterval(<string>)"],
    ['setTimeout("fe" + code, 10);', "setTimeout(<string>)"],
  ])("marks code run from a string as unreadable: %s", (source, api) => {
    expect(scanSource(source).filter((f) => f.unreadable)).toEqual([
      { line: 1, api, unreadable: true },
    ]);
  });

  it("takes a Worker with eval: false for a Worker, not for code from a string", () => {
    expect(scanSource('new Worker("w.js", { type: "module", eval: false });')).toEqual([
      { line: 1, api: "Worker" },
    ]);
  });

  it("still lets the same forms pass where they run no code and reach nothing", () => {
    expect(
      scanSource(`
        const C = this.constructor;
        class Copyable {
          copy() { return new this.constructor(this.value); }
          map() { return items.map((item) => new this.constructor(item)); }
          field = () => new this.constructor();
          constructor() { this.twin = () => new this.constructor(); }
          get clone() { return new this.constructor(); }
        }
        const name = request.constructor.name;
        if (a.constructor === b.constructor) {}
        setTimeout(resolve, 10);
        setTimeout(() => run(), 10);
        if (typeof require !== "undefined") {}
        const path = require.resolve("x");
        const rule = { require: /x/ };
        rule.require.test("y");
        const { top, parent } = layout;
        Reflect.get(config, "fetch");
        const s = window.top.location.href;
        const t = Reflect.get(globalThis, "crypto");
      `),
    ).toEqual([]);
  });
});

describe("readAnnotation", () => {
  it.each([
    ["loopback", "// network-policy: loopback — talks to the local bridge"],
    ["loopback-listener", "/** network-policy: loopback-listener — inbound only */"],
    ["configured-messenger-endpoint", "// network-policy: configured-messenger-endpoint — Matrix"],
  ])("reads the %s class", (expected, source) => {
    expect(readAnnotation(source)).toBe(expected);
  });

  it("returns null when there is no annotation", () => {
    expect(readAnnotation("// just a normal comment about the network")).toBeNull();
  });
});

describe("scanSource — npm packages, given a list of them", () => {
  const packages = new Map<string, PackageKind>([
    ["quiet-lib", "network-free"],
    ["chatty-lib", "network"],
    ["ws", "network-free"],
  ]);
  const firstParty = new Set(["@tdsp/own"]);
  const scan = (source: string) => scanSource(source, "x.ts", { packages, firstParty });

  it.each([
    ['import x from "axios";', 'import "axios"'],
    ['const x = require("node-fetch");', 'require("node-fetch")'],
    ['await import("mqtt");', 'import("mqtt")'],
    ['export { x } from "got";', 'export from "got"'],
    ['import x from "quiet-lib/sub";', 'import "quiet-lib/sub"'],
    ['import x from "#internal";', 'import "#internal"'],
    ['import x from "quic";', 'import "quic"'],
    ['import x from "file:///tmp/m.js";', 'import "file:///tmp/m.js"'],
  ])("finds a module the list does not name: %s", (source, api) => {
    expect(scan(source)).toEqual([{ line: 1, api, unlisted: true }]);
  });

  it("lets a module the list marks network-free pass, by its name as written", () => {
    expect(scan('import x from "quiet-lib";')).toEqual([]);
  });

  it("finds a module the list marks network, as it finds node:net", () => {
    expect(scan('import x from "chatty-lib";')).toEqual([{ line: 1, api: 'import "chatty-lib"' }]);
  });

  it("finds a package it knows to reach the network, whatever the list says", () => {
    expect(scan('import x from "ws";')).toEqual([{ line: 1, api: 'import "ws"' }]);
  });

  it("lets paths and the workspace's own packages pass, subpaths included", () => {
    expect(scan('import a from "./local.js"; import b from "../up.js";')).toEqual([]);
    expect(scan('import a from "@tdsp/own"; import b from "@tdsp/own/contract";')).toEqual([]);
  });

  it("lets a type-only import pass, since it reaches nothing at runtime", () => {
    expect(scan('import type { X } from "axios";')).toEqual([]);
  });

  it("records every module it looked up in the list, listed or not", () => {
    const imported = new Set<string>();
    scanSource(
      'import a from "quiet-lib"; import b from "axios"; import c from "./x.js";',
      "x.ts",
      {
        packages,
        firstParty,
        imported,
      },
    );
    expect([...imported].sort()).toEqual(["axios", "quiet-lib"]);
  });

  it("without a list, finds only the packages it knows to reach the network", () => {
    expect(scanSource('import x from "axios";')).toEqual([]);
    expect(scanSource('import x from "ws";')).toEqual([{ line: 1, api: 'import "ws"' }]);
  });
});

const GRANTED = {
  file: "infra/example-server/server.ts",
  zone: "A",
  destination: "loopback",
  reason: "A long enough written justification to satisfy the policy check.",
} as const;

function check(
  files: Record<string, string>,
  policy: Omit<NetworkPolicy, "packages"> & Partial<NetworkPolicy>,
): string[] {
  return checkPolicy({
    files: new Map(Object.entries(files)),
    policy: { packages: [], ...policy },
  });
}

describe("checkPolicy — both halves of the double opt-out are required", () => {
  const withPrimitive = '// network-policy: loopback\nawait fetch("http://127.0.0.1:1");';

  it("passes when the annotation and the policy entry agree", () => {
    expect(check({ [GRANTED.file]: withPrimitive }, { grants: [GRANTED] })).toEqual([]);
  });

  it("fails on a network primitive with neither half", () => {
    const violations = check({ [GRANTED.file]: 'await fetch("http://x");' }, { grants: [] });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("neither an annotation nor a network-policy.json entry");
  });

  it("fails on an annotation with no policy entry", () => {
    const violations = check({ [GRANTED.file]: withPrimitive }, { grants: [] });
    expect(violations[0]).toContain("no network-policy.json entry");
  });

  it("fails on a policy entry with no annotation at the code site", () => {
    const violations = check(
      { [GRANTED.file]: 'await fetch("http://127.0.0.1:1");' },
      { grants: [GRANTED] },
    );
    expect(violations[0]).toContain('no "network-policy:" annotation');
  });

  it("fails when the two halves disagree about the destination", () => {
    const violations = check(
      {
        [GRANTED.file]:
          '// network-policy: configured-messenger-endpoint\nawait fetch("http://x");',
      },
      { grants: [GRANTED] },
    );
    expect(violations[0]).toContain("the two halves must agree");
  });
});

describe("checkPolicy — the zone rules outrank whatever an entry claims", () => {
  it("refuses to grant a zero-network package, however the entry is worded", () => {
    const violations = check(
      { "packages/reconciliation/src/index.ts": '// network-policy: loopback\nfetch("http://x");' },
      {
        grants: [
          {
            file: "packages/reconciliation/src/index.ts",
            zone: "A",
            destination: "loopback",
            reason: "A long enough written justification to satisfy the policy check.",
          },
        ],
      },
    );
    expect(violations.join("\n")).toContain("zero-network package");
  });

  it("refuses a Zone A file a messenger endpoint", () => {
    const violations = check(
      {
        "packages/messenger-matrix/src/index.ts":
          '// network-policy: configured-messenger-endpoint\nfetch("http://x");',
      },
      {
        grants: [
          {
            file: "packages/messenger-matrix/src/index.ts",
            zone: "A",
            destination: "configured-messenger-endpoint",
            reason: "A long enough written justification to satisfy the policy check.",
          },
        ],
      },
    );
    expect(violations.join("\n")).toContain("may only reach loopback");
  });

  it("rejects a grant whose justification is not a real one", () => {
    const violations = check(
      { [GRANTED.file]: withAnnotation() },
      { grants: [{ ...GRANTED, reason: "needed" }] },
    );
    expect(violations.join("\n")).toContain("needs a real written justification");
  });

  it("rejects a stale entry for a file that no longer touches the network", () => {
    const violations = check({ [GRANTED.file]: "export const x = 1;" }, { grants: [GRANTED] });
    expect(violations.join("\n")).toContain("uses no network primitive");
  });

  it("refuses a form no scan can read, even in a file with a grant", () => {
    const violations = check(
      { [GRANTED.file]: '// network-policy: loopback\nglobalThis["fe" + "tch"]("http://x");' },
      { grants: [GRANTED] },
    );
    expect(violations.join("\n")).toContain("which no scan or reviewer can read");
  });

  it("rejects an entry for a file that does not exist at all", () => {
    const violations = check({}, { grants: [{ ...GRANTED, file: "infra/gone/x.ts" }] });
    expect(violations.join("\n")).toContain("no such scanned source file");
  });
});

describe("checkPolicy — every npm package the code imports is listed and read", () => {
  const entry = (name: string, kind: PackageKind, reason: string = GRANTED.reason) => ({
    name,
    kind,
    reason,
  });

  it("passes a listed network-free package without a grant", () => {
    expect(
      check(
        { "infra/x/a.ts": 'import x from "quiet-lib";' },
        { grants: [], packages: [entry("quiet-lib", "network-free")] },
      ),
    ).toEqual([]);
  });

  it("refuses an unlisted package, even in a file with a grant", () => {
    const violations = check(
      { [GRANTED.file]: `${withAnnotation()}\nimport x from "axios";` },
      { grants: [GRANTED] },
    );
    expect(violations).toEqual([
      `${GRANTED.file}: line 3 uses import "axios", which the "packages" of network-policy.json do not list — whether it reaches the network has to be read and recorded there first`,
    ]);
  });

  it("needs a grant for a package listed as network, as for a builtin", () => {
    const violations = check(
      { "infra/x/a.ts": 'import x from "chatty-lib";' },
      { grants: [], packages: [entry("chatty-lib", "network")] },
    );
    expect(violations.join("\n")).toContain(
      "neither an annotation nor a network-policy.json entry",
    );
  });

  it("rejects an entry no scanned file imports", () => {
    const violations = check({}, { grants: [], packages: [entry("gone-lib", "network-free")] });
    expect(violations).toEqual([
      'gone-lib: has a "packages" entry but no scanned source file imports it — remove the stale entry',
    ]);
  });

  it.each([
    [[entry("a-lib", "network-free"), entry("a-lib", "network-free")], "listed twice"],
    [[entry("a-lib", "sometimes" as PackageKind)], 'unknown kind "sometimes"'],
    [[entry("a-lib", "network-free", "fine")], "needs a real written justification"],
    [[entry("node:net", "network-free")], "one of Node's builtins"],
    [[entry("dns", "network-free")], "one of Node's builtins"],
    [[entry("./a-lib.js", "network-free")], "is a path"],
    [[entry("@tdsp/own/sub", "network-free")], "the workspace's own package"],
    [[entry("undici", "network-free")], "reaches the network whatever the entry says"],
    [[entry("ws/lib/websocket", "network-free")], "reaches the network whatever the entry says"],
  ])("refuses an entry the list cannot hold: %j", (packages, expected) => {
    const violations = checkPolicy({
      files: new Map([["infra/x/a.ts", `import x from ${JSON.stringify(packages[0]?.name)};`]]),
      policy: { grants: [], packages },
      workspace: {
        packages: new Map([["packages/own/package.json", "@tdsp/own"]]),
        dependencies: [],
      },
    });
    expect(violations.join("\n")).toContain(expected);
  });

  it("refuses a policy without a packages list, and fails every package import", () => {
    const violations = checkPolicy({
      files: new Map([["infra/x/a.ts", 'import x from "quiet-lib";']]),
      policy: { grants: [] } as unknown as NetworkPolicy,
    });
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain('has no "packages" list');
    expect(violations[1]).toContain('import "quiet-lib"');
  });
});

describe("checkPolicy — first-party only where pnpm-lock.yaml links the workspace package", () => {
  const packages = new Map([["packages/own/package.json", "@tdsp/own"]]);
  const dependencies = [{ file: "bridges/b/package.json", name: "@tdsp/own", spec: "workspace:*" }];
  const lock = (version: string, header = "lockfileVersion: '9.0'") =>
    parseLockfile(
      `${header}\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n\n  .: {}\n\n  bridges/b:\n    dependencies:\n      '@tdsp/own':\n        specifier: workspace:*\n        version: ${version}\n    dependenciesMeta:\n      '@tdsp/own':\n        injected: false\n\n  packages/own: {}\n\npackages:\n\n  x@1.0.0:\n    resolution: {integrity: sha512-x}\n`,
    );
  const run = (workspace: Partial<Workspace>) =>
    checkPolicy({
      files: new Map([["infra/x/a.ts", 'import x from "@tdsp/own";']]),
      policy: { grants: [], packages: [] },
      workspace: { packages, dependencies, ...workspace },
    });
  const unlisted =
    'infra/x/a.ts: line 1 uses import "@tdsp/own", which the "packages" of network-policy.json do not list — whether it reaches the network has to be read and recorded there first';

  it("reads what each importer's dependencies resolved to", () => {
    expect(lock("link:../../packages/own")).toEqual({
      dependencies: [
        { importer: "bridges/b", name: "@tdsp/own", version: "link:../../packages/own" },
      ],
    });
  });

  it("takes a package every importer links to its own directory for first-party", () => {
    expect(run({ lock: lock("link:../../packages/own") })).toEqual([]);
  });

  it.each([
    ["a package of the same name from elsewhere", "file:../evil"],
    ["a version from npm", "9.9.9"],
    ["a link to another directory", "link:../../packages/other"],
  ])("refuses a lock that resolves it to %s", (_, version) => {
    expect(run({ lock: lock(version) })).toEqual([
      `pnpm-lock.yaml: bridges/b resolves "@tdsp/own" to "${version}", not to a link to packages/own — netcheck takes it for first-party only when every importer links the workspace package`,
      unlisted,
    ]);
  });

  it("refuses a dependency the lock records no resolution for", () => {
    const workspace = {
      dependencies: [
        ...dependencies,
        { file: "package.json", name: "@tdsp/own", spec: "workspace:*" },
      ],
      lock: lock("link:../../packages/own"),
    };
    expect(run(workspace)).toEqual([
      'pnpm-lock.yaml: records no resolution of "@tdsp/own" for ., which package.json depends on — run pnpm install and commit the lock',
      unlisted,
    ]);
  });

  it.each([
    [
      "another lock format",
      lock("link:../../packages/own", "lockfileVersion: '6.0'"),
      'has lockfileVersion "6.0"',
    ],
    [
      "no importers section",
      parseLockfile("lockfileVersion: '9.0'\n\npackages:\n"),
      "has no importers section",
    ],
    [
      "a line it cannot read",
      parseLockfile(
        "lockfileVersion: '9.0'\nimporters:\n  bridges/b:\n    dependencies:\n      '@tdsp/own': link:../../packages/own\n",
      ),
      "has a line netcheck cannot read (line 5)",
    ],
    ["no lock at all", { dependencies: [], problem: "is missing" }, "is missing"],
  ])("takes nothing for first-party when it cannot read the lock: %s", (_, read, problem) => {
    const violations = run({ lock: read });
    expect(violations[0]).toContain(`pnpm-lock.yaml: ${problem}`);
    expect(violations[0]).toContain("none of them is taken for first-party");
    expect(violations.at(-1)).toBe(unlisted);
  });

  it.each([
    ["pnpm-workspace.yaml", "its overrides", "overrides:\n  '@tdsp/own': 9.9.9"],
    ["pnpm-workspace.yaml", "its overrides", "overrides:\n  'x>@tdsp/own@1': file:../evil"],
    [".pnpmfile.cjs", "a pnpm hook file", 'pkg.dependencies["@tdsp/own"] = "file:../evil";'],
  ])("refuses a first-party name in %s, before the lock shows it", (file, what, text) => {
    expect(
      run({ lock: lock("link:../../packages/own"), resolutionSettings: [{ file, what, text }] }),
    ).toEqual([
      `${file}: names "@tdsp/own" in ${what}, by which pnpm can resolve it to something other than the workspace package — netcheck does not take it for first-party then`,
      unlisted,
    ]);
  });

  it("lets a setting pass that names only another package", () => {
    const text = "overrides:\n  '@tdsp/own-extra': 1.0.0\n  lodash: 4.17.21";
    expect(
      run({
        lock: lock("link:../../packages/own"),
        resolutionSettings: [{ file: "pnpm-workspace.yaml", what: "its overrides", text }],
      }),
    ).toEqual([]);
  });

  it("reads the overrides block of pnpm-workspace.yaml and a hook file, nothing else", () => {
    const root = mkdtempSync(`${tmpdir()}/netcheck-settings-`);
    try {
      writeFileSync(
        `${root}/pnpm-workspace.yaml`,
        "packages:\n  - 'packages/*'\noverrides:\n  '@tdsp/own': 9.9.9\nallowBuilds:\n  x: true\n",
      );
      writeFileSync(`${root}/.pnpmfile.cjs`, "module.exports = {};\n");
      expect(collectResolutionSettings(root)).toEqual([
        {
          file: "pnpm-workspace.yaml",
          what: "its overrides",
          text: "overrides:\n  '@tdsp/own': 9.9.9",
        },
        { file: ".pnpmfile.cjs", what: "a pnpm hook file", text: "module.exports = {};\n" },
      ]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("reads the repository's own lock, and finds no setting that redirects", () => {
    const read = readLockfile(repoRoot);
    expect(read.problem).toBeUndefined();
    expect(read.dependencies).toContainEqual({
      importer: "bridges/email-bridge",
      name: "@tdsp/bridge-log",
      version: "link:../../packages/bridge-log",
    });
    expect(collectResolutionSettings(repoRoot)).toEqual([]);
  });
});

describe("checkPolicy — first-party only in the @tdsp/ scope and linked with workspace:", () => {
  const own = "packages/own/package.json";
  const run = (packages: Record<string, string>, dependencies: Workspace["dependencies"]) =>
    checkPolicy({
      files: new Map([["infra/x/a.ts", 'import x from "@tdsp/own"; import y from "axios";']]),
      policy: { grants: [], packages: [] },
      workspace: { packages: new Map(Object.entries(packages)), dependencies },
    });
  const unlisted = (name: string) =>
    `infra/x/a.ts: line 1 uses import "${name}", which the "packages" of network-policy.json do not list — whether it reaches the network has to be read and recorded there first`;

  it("takes a @tdsp/ package that every dependency links with workspace: for first-party", () => {
    expect(
      run({ [own]: "@tdsp/own" }, [
        { file: "bridges/b/package.json", name: "@tdsp/own", spec: "workspace:*" },
        { file: "package.json", name: "@tdsp/own", spec: "workspace:^" },
      ]),
    ).toEqual([unlisted("axios")]);
  });

  it("refuses a workspace package outside the @tdsp/ scope, and its import is unlisted", () => {
    expect(
      run({ [own]: "@tdsp/own", "packages/axios/package.json": "axios" }, [
        { file: "bridges/b/package.json", name: "axios", spec: "workspace:*" },
      ]),
    ).toEqual([
      'packages/axios/package.json: names its package "axios", outside the @tdsp/ scope, so netcheck does not take it for first-party',
      unlisted("axios"),
    ]);
  });

  it.each([
    ["a version range", "^1.0.0"],
    ["an alias of another package", "npm:axios@1"],
    ["a link outside the workspace", "link:../elsewhere"],
    ["a file", "file:../own.tgz"],
  ])("refuses a dependency on a first-party name with %s, in any package.json", (_, spec) => {
    for (const file of ["bridges/b/package.json", "package.json"]) {
      expect(
        run({ [own]: "@tdsp/own" }, [
          { file: "packages/c/package.json", name: "@tdsp/own", spec: "workspace:*" },
          { file, name: "@tdsp/own", spec },
        ]),
      ).toEqual([
        `${file}: depends on "@tdsp/own" as "${spec}", not with workspace:, so pnpm may install it from npm — netcheck takes it for first-party only when every dependency on it uses workspace:`,
        unlisted("@tdsp/own"),
        unlisted("axios"),
      ]);
    }
  });

  it("does not take a @tdsp/ name for first-party when no workspace package has it", () => {
    expect(
      run({}, [{ file: "bridges/b/package.json", name: "@tdsp/own", spec: "workspace:*" }]),
    ).toEqual([unlisted("@tdsp/own"), unlisted("axios")]);
  });
});

function withAnnotation(): string {
  return '// network-policy: loopback\nawait fetch("http://127.0.0.1:1");';
}

/**
 * The check that makes the whole thing load-bearing rather than
 * decorative: the real repository, as it actually stands right now, must
 * satisfy its own policy. This is what turns a fresh `fetch()` added
 * anywhere in `packages/`, `bridges/`, `infra/` or `tools/` into a red build.
 */
describe("the repository itself", () => {
  it("satisfies its own network-egress policy", async () => {
    const policy = JSON.parse(
      await import("node:fs").then((fs) =>
        fs.readFileSync(`${repoRoot}/network-policy.json`, "utf8"),
      ),
    ) as NetworkPolicy;
    expect(
      checkPolicy({
        files: collectSourceFiles(repoRoot),
        policy,
        workspace: collectWorkspace(repoRoot),
      }),
    ).toEqual([]);
  });

  it("actually scans a non-trivial number of files, so a broken glob cannot pass silently", () => {
    expect(collectSourceFiles(repoRoot).size).toBeGreaterThan(20);
  });

  it("reads the workspace's own packages and every dependency, the root's included", () => {
    const workspace = collectWorkspace(repoRoot);
    expect(workspace.packages.get("packages/document-protocol/package.json")).toBe(
      "@tdsp/document-protocol",
    );
    expect(workspace.packages.get("bridges/email-bridge/package.json")).toBe("@tdsp/email-bridge");
    expect([...workspace.packages.keys()]).not.toContain("package.json");
    expect(workspace.dependencies).toContainEqual({
      file: "bridges/email-bridge/package.json",
      name: "@tdsp/loopback",
      spec: "workspace:*",
    });
    expect(workspace.dependencies.some((d) => d.file === "package.json")).toBe(true);
  });
});
