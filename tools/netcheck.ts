import { globSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import ts from "typescript";

/**
 * The static layer of the network-egress policy (docs/network-policy.md):
 * find every network primitive in
 * first-party source and require each one to be covered by a **human
 * double opt-out** — a file-level annotation at the code site *and* a
 * matching, justified entry in `network-policy.json`. Either alone fails.
 *
 * **Why an AST walk and not a grep.** Half this repository's doc comments
 * legitimately talk *about* `fetch()` — `crypto-machine.ts` alone says
 * "matrix-api.ts's fetch() is the sole transport". A regex flags all of
 * those, and a check that cries wolf trains reviewers to add policy
 * entries reflexively, which is exactly what destroys a double opt-out's
 * value. The TypeScript AST sees code and ignores comments and strings
 * for free.
 *
 * **Why `*.test.ts` is excluded.** Test files legitimately open loopback
 * servers and fetch them all over this repository, and granting a dozen
 * of them would be noise. This mirrors the carve-out
 * `.dependency-cruiser.cjs` already makes for the same reason. The gap is
 * covered better elsewhere than static analysis could: the Vitest runtime
 * guard checks the *actual destination* of every connection a test makes,
 * which is a stronger statement than "this file mentions fetch". Test
 * files also never ship.
 */

/**
 * Node's own modules that reach no network. Every other builtin is a finding: one that is
 * not listed here, or that a later Node adds, counts as able to reach the network until
 * someone reads it and lists it. `_http_client`, `_tls_wrap` and `inspector`
 * (`inspector.open()` listens on a port) are left off for that reason.
 *
 * `child_process`, `worker_threads` and `cluster` are listed though a program a file
 * starts can reach anything: none of the three destination classes says what `gpg` or
 * `docker` reaches, so a grant would misstate it; docs/network-policy.md names process
 * start as a blind spot of this scan instead.
 */
const NETWORK_FREE_BUILTINS = new Set([
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "diagnostics_channel",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "module",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "sqlite",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "test",
  "test/reporters",
  "timers",
  "timers/promises",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "wasi",
  "worker_threads",
  "zlib",
]);

/** Node's builtins whose job is to run code from a string, which no scan can read. */
const CODE_RUNNING_BUILTINS = new Set(["vm"]);

/** Every builtin this Node knows, without the `node:` prefix. */
const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

/**
 * Packages from npm that cannot be imported without the ability to talk to a network.
 * A subpath matches too (`ws/lib/websocket`): it reaches the same sockets. This list holds
 * for every caller, whether or not it passes a list of packages (`ScanOptions`), and outranks
 * an entry of that list that calls one of them network-free.
 */
const FORBIDDEN_PACKAGES = new Set([
  // The HTTP client behind Node's own `fetch`, importable on its own.
  "undici",
  "ws",
  "socket.io",
  "socket.io-client",
  "simple-peer",
  "y-webrtc",
  "y-websocket",
  // bridges/email-bridge's own SMTP/IMAP libraries — each
  // opens real sockets entirely inside its own code (nodemailer's SMTP
  // client, imapflow's IMAP client), invisible to this AST walk the same
  // way ws/socket.io/simple-peer already are, so both are named here
  // explicitly rather than left for the static scanner to silently miss.
  // mailparser is deliberately not listed: it only parses an already-
  // fetched message buffer, no network I/O of its own.
  "imapflow",
  "nodemailer",
]);

function isForbiddenPackage(specifier: string): boolean {
  return [...FORBIDDEN_PACKAGES].some(
    (name) => specifier === name || specifier.startsWith(`${name}/`),
  );
}

type ModuleClass = "allowed" | "network" | "unreadable" | "unlisted";

/** The npm package a bare specifier names: `ws` of `ws/lib/websocket`, `@a/b` of `@a/b/c`. */
function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function classifyModule(specifier: string, options: ScanOptions): ModuleClass {
  // A module whose source is the specifier itself: code no scan reads.
  if (/^(data|blob):/i.test(specifier)) {
    return "unreadable";
  }
  // A module loaded from a server is a request to that server.
  if (/^https?:/i.test(specifier)) {
    return "network";
  }
  const prefixed = specifier.startsWith("node:");
  const bare = prefixed ? specifier.slice("node:".length) : specifier;
  if (prefixed || BUILTINS.has(bare)) {
    if (CODE_RUNNING_BUILTINS.has(bare)) {
      return "unreadable";
    }
    return NETWORK_FREE_BUILTINS.has(bare) ? "allowed" : "network";
  }
  // A path is first-party code, which the scan reads where it lies.
  if (/^\.{0,2}\//.test(specifier)) {
    return "allowed";
  }
  const { packages, firstParty } = options;
  const forbidden = isForbiddenPackage(bare);
  // The workspace's own packages are scanned themselves, by name and by subpath.
  if (!forbidden && firstParty?.has(packageName(specifier))) {
    return "allowed";
  }
  if (packages === undefined) {
    return forbidden ? "network" : "allowed";
  }
  // Only a name the list carries as written: a subpath of a listed package may reach what
  // the package's main entry does not, so it is read and listed on its own. Whatever else
  // remains (a package nobody has read, a `#` import that package.json maps to anything, a
  // builtin of a later Node that this Node does not know) fails closed.
  options.imported?.add(specifier);
  const kind = packages.get(specifier);
  if (kind === undefined) {
    return "unlisted";
  }
  return forbidden || kind === "network" ? "network" : "allowed";
}

/**
 * Ambient globals that open a connection with no import statement at all. The browser
 * loaders among them (`Image`, `Audio`, `Worker`, `SharedWorker`, `FontFace`,
 * `importScripts`) fetch the URL they are given. The match is by name, so Node's
 * `Worker` from `worker_threads` counts as well.
 */
const FORBIDDEN_GLOBALS = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "RTCPeerConnection",
  "RTCDataChannel",
  "webkitRTCPeerConnection",
  "WebTransport",
  "Image",
  "Audio",
  "Worker",
  "SharedWorker",
  "FontFace",
  "importScripts",
]);

/**
 * Globals that run code from a string: no scan reads that code, so a use is unreadable
 * whatever the policy says.
 */
const CODE_GLOBALS = new Set(["eval", "Function"]);

/**
 * Properties of a window that are a window too: `window.top.fetch` is `fetch`.
 */
const WINDOW_PROPERTIES = new Set(["top", "parent", "frames", "opener"]);

/** Node's functions that load native code or an internal binding below `net` and `dgram`. */
const PROCESS_LOADERS = new Set(["binding", "_linkedBinding", "dlopen"]);

/** Functions whose first argument a browser runs as code when it is a string. */
const TIMERS = new Set(["setTimeout", "setInterval"]);

/**
 * Names under which code reaches the global object. `globalThis.fetch` is the same
 * function as `fetch`, so a global is a primitive as a property of one of these too.
 */
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

export type DestinationClass = "loopback" | "loopback-listener" | "configured-messenger-endpoint";

const DESTINATION_CLASSES: readonly DestinationClass[] = [
  "loopback",
  "loopback-listener",
  "configured-messenger-endpoint",
];

export interface NetworkFinding {
  readonly line: number;
  readonly api: string;
  /**
   * The scan cannot tell what this reaches: a computed key on the global object, or a
   * module specifier that is not a literal. No grant makes it acceptable, because a
   * reviewer cannot read what the grant would cover either.
   */
  readonly unreadable?: true;
  /**
   * A module that the list of packages (`ScanOptions`) does not name. No grant makes it
   * acceptable: no one has read whether it reaches the network.
   */
  readonly unlisted?: true;
}

export interface PolicyGrant {
  readonly file: string;
  readonly zone: "A" | "B";
  readonly destination: DestinationClass;
  readonly reason: string;
}

/**
 * What an npm package does to the code that imports it: `network`, it can reach the network,
 * so the file needs a grant as for a builtin like `node:net`; `network-free`, it cannot.
 */
export type PackageKind = "network" | "network-free";

const PACKAGE_KINDS: readonly PackageKind[] = ["network", "network-free"];

/** An npm package first-party code imports, as read by the CI role: one module specifier. */
export interface PackageEntry {
  readonly name: string;
  readonly kind: PackageKind;
  readonly reason: string;
}

export interface NetworkPolicy {
  readonly grants: readonly PolicyGrant[];
  readonly packages: readonly PackageEntry[];
}

/**
 * Packages that must contain no network primitive at all, under any
 * policy entry — Zone A's "zero network" tier. A grant
 * naming one of these is itself a violation, so the policy file cannot
 * quietly re-permit what the architecture forbids.
 */
const ZERO_NETWORK_PREFIXES = [
  "packages/reconciliation/",
  "packages/document-protocol/",
  "packages/messenger-port/",
  "packages/messenger-mock/",
];

/** Everything under `packages/` is Zone A: it may never reach a real messenger. */
const ZONE_A_PREFIX = "packages/";

export interface ScanOptions {
  /**
   * The modules from npm the scanned code may import, by specifier as written, each marked
   * as network-policy.json's `packages` marks it. Given, a specifier that is no path, no
   * builtin and no first-party package is a finding unless this names it, and one it marks
   * `network` is a finding as a builtin like `node:net` is. Left out, only the packages
   * netcheck itself knows to reach the network are findings.
   */
  readonly packages?: ReadonlyMap<string, PackageKind>;
  /**
   * The names of the scanned code's own packages: importing one, or a subpath of one, is
   * no finding, since the scan reads that package's source itself.
   */
  readonly firstParty?: ReadonlySet<string>;
  /** Filled with every specifier the scan looked up in `packages`, listed or not. */
  readonly imported?: Set<string>;
}

/** Finds every network primitive actually used as code in one source file. */
export function scanSource(
  source: string,
  fileName = "input.ts",
  options: ScanOptions = {},
): NetworkFinding[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const findings: NetworkFinding[] = [];
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const { globals: aliases, navigators } = globalObjectAliases(sourceFile);
  // `globalThis`, `window.self`, `window.top`, `globalThis["window"]`, `document.defaultView`,
  // a frame's `contentWindow`, or a local alias of one of them. The match is by name: a
  // file's own variable called `window` or `self` counts too, and renaming it is the way
  // out, since honouring the shadowing would let a parameter named `self` anywhere in the
  // file hide `self.fetch` everywhere else.
  const isGlobalObject = (expression: ts.Expression): boolean =>
    isGlobalObjectExpression(expression, aliases);
  const isNavigator = (expression: ts.Expression): boolean =>
    isNavigatorExpression(expression, aliases, navigators);
  const createRequireNames = createRequireBindings(sourceFile);
  // `createRequire`, `module.createRequire`, or a local name it was imported or
  // destructured as (`import { createRequire as cr } from "node:module"`).
  const isCreateRequire = (callee: ts.Expression): boolean => {
    const node = skipParentheses(callee);
    if (ts.isIdentifier(node)) {
      return node.text === "createRequire" || createRequireNames.has(node.text);
    }
    return ts.isPropertyAccessExpression(node) && node.name.text === "createRequire";
  };
  const requireNames = createRequireResults(sourceFile, isCreateRequire);
  // `require(…)`, `module.require(…)`, `createRequire(url)(…)`, or a variable that holds
  // `createRequire(url)`.
  const isRequire = (callee: ts.Expression): boolean => {
    const node = skipParentheses(callee);
    if (ts.isIdentifier(node)) {
      return node.text === "require" || requireNames.has(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) {
      return node.name.text === "require";
    }
    return ts.isCallExpression(node) && isCreateRequire(node.expression);
  };
  // `process.getBuiltinModule("node:net")` loads a builtin with no import at all.
  const isGetBuiltinModule = (callee: ts.Expression): boolean => {
    const node = skipParentheses(callee);
    return (
      (ts.isIdentifier(node) && node.text === "getBuiltinModule") ||
      (ts.isPropertyAccessExpression(node) && node.name.text === "getBuiltinModule")
    );
  };
  const moduleFinding = (
    node: ts.Node,
    specifier: ts.Expression | undefined,
    api: (text: string) => string,
  ) => {
    const text = specifier === undefined ? undefined : literalText(specifier);
    if (text === undefined) {
      findings.push({ line: lineOf(node), api: api("<computed>"), unreadable: true });
      return;
    }
    const kind = classifyModule(text, options);
    if (kind === "network") {
      findings.push({ line: lineOf(node), api: api(`"${text}"`) });
    } else if (kind === "unlisted") {
      findings.push({ line: lineOf(node), api: api(`"${text}"`), unlisted: true });
    } else if (kind === "unreadable") {
      const shown = text.length > 40 ? `${text.slice(0, 40)}…` : text;
      findings.push({ line: lineOf(node), api: api(`"${shown}"`), unreadable: true });
    }
  };
  // A global reached by name: a network primitive, or code run from a string.
  const globalFinding = (node: ts.Node, name: string): void => {
    if (FORBIDDEN_GLOBALS.has(name)) {
      findings.push({ line: lineOf(node), api: name });
    } else if (CODE_GLOBALS.has(name) && !isOnlyCompared(node)) {
      findings.push({ line: lineOf(node), api: name, unreadable: true });
    }
  };

  const visit = (node: ts.Node): void => {
    // `import ... from "node:net"` — but a type-only import creates no
    // runtime capability, and several files legitimately import only the
    // `Server`/`Socket` types to annotate a value they never construct.
    if (ts.isImportDeclaration(node) && !isTypeOnlyImport(node)) {
      moduleFinding(node, node.moduleSpecifier, (text) => `import ${text}`);
    }
    // `import net = require("node:net")`, TypeScript's own form of `require`.
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      moduleFinding(node, node.moduleReference.expression, (text) => `require(${text})`);
    }
    // `export { connect } from "node:net"` and `export * from "node:net"` hand the
    // module's functions on, and a file that imports them imports only a local module.
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      !isTypeOnlyExport(node)
    ) {
      moduleFinding(node, node.moduleSpecifier, (text) => `export from ${text}`);
    }
    if (ts.isCallExpression(node)) {
      // `await import("node:net")`
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        moduleFinding(node, node.arguments[0], (text) => `import(${text})`);
      } else if (isRequire(node.expression)) {
        moduleFinding(node, node.arguments[0], (text) => `require(${text})`);
      } else if (isGetBuiltinModule(node.expression)) {
        moduleFinding(node, node.arguments[0], (text) => `getBuiltinModule(${text})`);
      }
    }
    // `navigator.sendBeacon(...)`, also as `window.navigator.sendBeacon` or with a
    // literal key.
    if (
      (ts.isPropertyAccessExpression(node) &&
        node.name.text === "sendBeacon" &&
        isNavigator(node.expression)) ||
      (ts.isElementAccessExpression(node) &&
        literalText(node.argumentExpression) === "sendBeacon" &&
        isNavigator(node.expression))
    ) {
      findings.push({ line: lineOf(node), api: "navigator.sendBeacon" });
    }
    // `globalThis.fetch`, `window.WebSocket`
    if (ts.isPropertyAccessExpression(node) && isGlobalObject(node.expression)) {
      globalFinding(node, node.name.text);
    }
    // `globalThis["fetch"]`; and `globalThis["fe" + "tch"]` or `globalThis[name]`, which
    // no scan can read, so it is refused whatever the policy says.
    if (ts.isElementAccessExpression(node) && isGlobalObject(node.expression)) {
      const key = literalText(node.argumentExpression);
      if (key === undefined) {
        findings.push({
          line: lineOf(node),
          api: `${node.expression.getText(sourceFile)}[<computed>]`,
          unreadable: true,
        });
      } else {
        globalFinding(node, key);
      }
    }
    // `const { fetch } = globalThis`, nested (`const { window: { fetch } } = globalThis`) or
    // as a parameter (`function f({ fetch } = globalThis)`). The renaming form `{ fetch: f }`
    // is already a reference to the name `fetch` below; a computed key cannot be read.
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const source = patternSource(node.parent, aliases, navigators);
      const key = bindingKey(node);
      if (source !== undefined && key === undefined) {
        findings.push({ line: lineOf(node), api: "destructured <computed>", unreadable: true });
      } else if (source === "global" && key !== undefined) {
        const renamed = node.propertyName !== undefined && ts.isIdentifier(node.propertyName);
        if (!renamed) {
          globalFinding(node, key);
        }
      } else if (source === "navigator" && key === "sendBeacon") {
        findings.push({ line: lineOf(node), api: "navigator.sendBeacon" });
      }
    }
    // `Reflect.get(globalThis, "fetch")` and the property descriptors: a key read through
    // a function instead of an access.
    if (ts.isCallExpression(node) && isPropertyReader(node.expression)) {
      const [target, keyArgument] = node.arguments;
      if (target !== undefined && (isGlobalObject(target) || isNavigator(target))) {
        const key = keyArgument === undefined ? undefined : literalText(keyArgument);
        if (key === undefined) {
          findings.push({
            line: lineOf(node),
            api: `${node.expression.getText(sourceFile)}(<global>, <computed>)`,
            unreadable: true,
          });
        } else if (isNavigator(target)) {
          if (key === "sendBeacon") {
            findings.push({ line: lineOf(node), api: "navigator.sendBeacon" });
          }
        } else {
          globalFinding(node, key);
        }
      }
    }
    // `process.binding("tcp_wrap")`, `process.dlopen(…)`, `Module._load("net")`: they load
    // code below `net` and `dgram`, past the runtime guard too. Nothing here needs them,
    // so any use is refused.
    if (
      ts.isPropertyAccessExpression(node) &&
      ((PROCESS_LOADERS.has(node.name.text) && isProcess(node.expression)) ||
        node.name.text === "_load")
    ) {
      findings.push({
        line: lineOf(node),
        api: `${node.expression.getText(sourceFile)}.${node.name.text}`,
        unreadable: true,
      });
    }
    // A loader passed on instead of called (`const g = process.getBuiltinModule`): what it
    // loads is decided where it is called, which the scan does not follow.
    if (isLoaderValue(node, createRequireNames)) {
      findings.push({
        line: lineOf(node),
        api: `${node.getText(sourceFile)} as a value`,
        unreadable: true,
      });
    }
    // `(function () {}).constructor("return fetch")()` reaches the Function constructor
    // without its name. `new this.constructor(…)` in a class's own code builds another
    // instance of the class; `this` elsewhere is whatever a caller binds.
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      isConstructorAccess(node.expression) &&
      !(ts.isNewExpression(node) && isClassInstanceConstructor(node.expression))
    ) {
      findings.push({ line: lineOf(node), api: ".constructor(…)", unreadable: true });
    }
    // `new Worker(code, { eval: true })` runs a string as code.
    if (
      ts.isNewExpression(node) &&
      isGlobalName(node.expression, "Worker", isGlobalObject) &&
      node.arguments?.[1] !== undefined &&
      evaluatesCode(node.arguments[1])
    ) {
      findings.push({ line: lineOf(node), api: "Worker with eval", unreadable: true });
    }
    // `setTimeout("fetch(u)")`: a browser runs a string argument as code.
    if (
      ts.isCallExpression(node) &&
      [...TIMERS].some((name) => isGlobalName(node.expression, name, isGlobalObject)) &&
      node.arguments[0] !== undefined &&
      isStringLike(node.arguments[0])
    ) {
      findings.push({
        line: lineOf(node),
        api: `${node.expression.getText(sourceFile)}(<string>)`,
        unreadable: true,
      });
    }
    // A reference to an ambient global: `fetch(...)`, `new WebSocket(...)`,
    // and also the aliasing forms (`const f = fetch`) that a call-only
    // check would walk straight past.
    if (
      ts.isIdentifier(node) &&
      (FORBIDDEN_GLOBALS.has(node.text) || CODE_GLOBALS.has(node.text)) &&
      isGlobalReference(node)
    ) {
      globalFinding(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return findings;
}

/**
 * True when `node` is compared without running code: an operand of `===` or `!==`, or the
 * right operand of `instanceof`. Libraries test `x.constructor === Function` or
 * `x instanceof Function` to tell a function from a value. `==` and `!=` are not among
 * them: they convert an object operand and call its `valueOf` with it as `this`. Nor is a
 * left operand of `instanceof`, which is handed to the right operand's `Symbol.hasInstance`;
 * the right operand's own is fixed (`Function.prototype[Symbol.hasInstance]` is not
 * writable).
 */
function isOnlyCompared(node: ts.Node): boolean {
  let current = node;
  while (current.parent !== undefined && ts.isParenthesizedExpression(current.parent)) {
    current = current.parent;
  }
  const parent = current.parent;
  if (parent === undefined || !ts.isBinaryExpression(parent)) {
    return false;
  }
  const operator = parent.operatorToken.kind;
  if (
    operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    operator === ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return true;
  }
  return operator === ts.SyntaxKind.InstanceOfKeyword && parent.right === current;
}

function isConstructorAccess(callee: ts.Expression): boolean {
  const node = skipParentheses(callee);
  return ts.isPropertyAccessExpression(node) && node.name.text === "constructor";
}

/**
 * `this.constructor` where `this` is a class's instance: in a non-static method, accessor,
 * field or the constructor of a class, with only arrow functions in between, which keep
 * the class's `this`, and not in the member's computed key or a decorator, which run with
 * the enclosing scope's `this`. In a static member or a static block, `this` is the class itself, a
 * function, so `this.constructor` is `Function`. In a `function` or an object literal's
 * method, `this` is whatever a caller binds with `.call`, a function among them.
 */
function isClassInstanceConstructor(callee: ts.Expression): boolean {
  const node = skipParentheses(callee);
  if (!ts.isPropertyAccessExpression(node) || node.expression.kind !== ts.SyntaxKind.ThisKeyword) {
    return false;
  }
  let scope: ts.Node | undefined = node.parent;
  while (scope !== undefined) {
    if (ts.isArrowFunction(scope)) {
      scope = scope.parent;
      continue;
    }
    // A member's computed key and its decorators are evaluated outside the member, with the
    // enclosing scope's `this`.
    if (ts.isComputedPropertyName(scope) || ts.isDecorator(scope)) {
      return false;
    }
    if (ts.isConstructorDeclaration(scope)) {
      return ts.isClassLike(scope.parent);
    }
    if (
      ts.isMethodDeclaration(scope) ||
      ts.isGetAccessorDeclaration(scope) ||
      ts.isSetAccessorDeclaration(scope) ||
      ts.isPropertyDeclaration(scope)
    ) {
      const isStatic = (ts.getModifiers(scope) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword,
      );
      return ts.isClassLike(scope.parent) && !isStatic;
    }
    if (ts.isClassStaticBlockDeclaration(scope)) {
      return false;
    }
    if (ts.isFunctionLike(scope) || ts.isSourceFile(scope)) {
      return false;
    }
    scope = scope.parent;
  }
  return false;
}

function skipParentheses(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** The text of a string literal or a template without substitutions; otherwise undefined. */
function literalText(node: ts.Expression): string | undefined {
  const inner = skipParentheses(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text;
  }
  return undefined;
}

/**
 * Local names of `createRequire`: imported under another name, or destructured from
 * `node:module`, such as `const { createRequire: cr } = module`.
 */
function createRequireBindings(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "createRequire") {
      names.add(node.name.text);
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const property =
        node.propertyName !== undefined && ts.isIdentifier(node.propertyName)
          ? node.propertyName.text
          : node.name.text;
      if (property === "createRequire") {
        names.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return names;
}

/** Variables that hold `createRequire(url)`, which loads modules as `require` does. */
function createRequireResults(
  sourceFile: ts.SourceFile,
  isCreateRequire: (callee: ts.Expression) => boolean,
): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const initializer = skipParentheses(node.initializer);
      if (ts.isCallExpression(initializer) && isCreateRequire(initializer.expression)) {
        names.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return names;
}

/**
 * True for an expression that is the global object: one of its names, a window property
 * of it, `document.defaultView`, a frame's `contentWindow`, or an alias.
 */
function isGlobalObjectExpression(
  expression: ts.Expression,
  aliases: ReadonlySet<string>,
): boolean {
  const node = skipParentheses(expression);
  if (ts.isIdentifier(node)) {
    return GLOBAL_OBJECTS.has(node.text) || aliases.has(node.text);
  }
  let name: string | undefined;
  let object: ts.Expression;
  if (ts.isPropertyAccessExpression(node)) {
    name = node.name.text;
    object = node.expression;
  } else if (ts.isElementAccessExpression(node)) {
    name = literalText(node.argumentExpression);
    object = node.expression;
  } else {
    return false;
  }
  if (name === undefined) {
    return false;
  }
  if (name === "contentWindow") {
    return true;
  }
  if (name === "defaultView") {
    const target = skipParentheses(object);
    return (
      (ts.isIdentifier(target) && target.text === "document") ||
      (ts.isPropertyAccessExpression(target) &&
        target.name.text === "document" &&
        isGlobalObjectExpression(target.expression, aliases))
    );
  }
  return (
    (GLOBAL_OBJECTS.has(name) || WINDOW_PROPERTIES.has(name)) &&
    isGlobalObjectExpression(object, aliases)
  );
}

function isNavigatorExpression(
  expression: ts.Expression,
  aliases: ReadonlySet<string>,
  navigators: ReadonlySet<string>,
): boolean {
  const node = skipParentheses(expression);
  if (ts.isIdentifier(node)) {
    return node.text === "navigator" || navigators.has(node.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "navigator" && isGlobalObjectExpression(node.expression, aliases);
  }
  if (ts.isElementAccessExpression(node)) {
    return (
      literalText(node.argumentExpression) === "navigator" &&
      isGlobalObjectExpression(node.expression, aliases)
    );
  }
  return false;
}

/**
 * Variables that hold the global object (`const g = globalThis`) or `navigator`
 * (`const n = navigator`), in the order the file declares them.
 */
function globalObjectAliases(sourceFile: ts.SourceFile): {
  globals: Set<string>;
  navigators: Set<string>;
} {
  const globals = new Set<string>();
  const navigators = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      if (isGlobalObjectExpression(node.initializer, globals)) {
        globals.add(node.name.text);
      } else if (isNavigatorExpression(node.initializer, globals, navigators)) {
        navigators.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return { globals, navigators };
}

/** The key a binding element reads: `fetch` in `{ fetch }`, `{ fetch: f }` or `{ ["fetch"]: f }`. */
function bindingKey(element: ts.BindingElement): string | undefined {
  const property = element.propertyName;
  if (property === undefined) {
    return ts.isIdentifier(element.name) ? element.name.text : undefined;
  }
  if (ts.isComputedPropertyName(property)) {
    return literalText(property.expression);
  }
  return ts.isIdentifier(property) || ts.isStringLiteral(property) ? property.text : undefined;
}

/**
 * What an object binding pattern destructures, when that is the global object or
 * `navigator`: from a declaration's or a parameter's initializer, or nested in a pattern
 * that does.
 */
function patternSource(
  pattern: ts.ObjectBindingPattern,
  globals: ReadonlySet<string>,
  navigators: ReadonlySet<string>,
): "global" | "navigator" | undefined {
  const parent = pattern.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer) {
    if (isGlobalObjectExpression(parent.initializer, globals)) {
      return "global";
    }
    if (isNavigatorExpression(parent.initializer, globals, navigators)) {
      return "navigator";
    }
    return undefined;
  }
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)) {
    if (patternSource(parent.parent, globals, navigators) !== "global") {
      return undefined;
    }
    const key = bindingKey(parent);
    if (key === "navigator") {
      return "navigator";
    }
    return key !== undefined && (GLOBAL_OBJECTS.has(key) || WINDOW_PROPERTIES.has(key))
      ? "global"
      : undefined;
  }
  return undefined;
}

/** `Reflect.get`, `Reflect.getOwnPropertyDescriptor`, `Object.getOwnPropertyDescriptor`. */
function isPropertyReader(callee: ts.Expression): boolean {
  const node = skipParentheses(callee);
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) {
    return false;
  }
  const owner = node.expression.text;
  const method = node.name.text;
  return (
    (owner === "Reflect" && (method === "get" || method === "getOwnPropertyDescriptor")) ||
    (owner === "Object" && method === "getOwnPropertyDescriptor")
  );
}

/** `process`, or `process` reached through the global object. */
function isProcess(expression: ts.Expression): boolean {
  const node = skipParentheses(expression);
  if (ts.isIdentifier(node)) {
    return node.text === "process";
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "process" &&
    isGlobalObjectExpression(node.expression, new Set())
  );
}

/** `Worker`, `window.Worker`: a global reached by its name. */
function isGlobalName(
  expression: ts.Expression,
  name: string,
  isGlobalObject: (expression: ts.Expression) => boolean,
): boolean {
  const node = skipParentheses(expression);
  if (ts.isIdentifier(node)) {
    return node.text === name;
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === name &&
    isGlobalObject(node.expression)
  );
}

/** An options literal with `eval` set to anything but `false`. */
function evaluatesCode(options: ts.Expression): boolean {
  const node = skipParentheses(options);
  if (!ts.isObjectLiteralExpression(node)) {
    return false;
  }
  return node.properties.some((property) => {
    if (ts.isShorthandPropertyAssignment(property)) {
      return property.name.text === "eval";
    }
    if (!ts.isPropertyAssignment(property)) {
      return false;
    }
    const key =
      ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
        ? property.name.text
        : undefined;
    return key === "eval" && property.initializer.kind !== ts.SyntaxKind.FalseKeyword;
  });
}

/** A string literal, a template, or a concatenation with one. */
function isStringLike(expression: ts.Expression): boolean {
  const node = skipParentheses(expression);
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  ) {
    return true;
  }
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (isStringLike(node.left) || isStringLike(node.right))
  );
}

/**
 * A loader used other than by a call: `require`, `createRequire` (or a local name of it)
 * or `getBuiltinModule` passed on, assigned or stored. `typeof require` asks only whether
 * it exists; `require.resolve` and `require.main` load nothing.
 */
function isLoaderValue(node: ts.Node, createRequireNames: ReadonlySet<string>): boolean {
  const parent = node.parent;
  if (parent === undefined) {
    return false;
  }
  if (ts.isIdentifier(node)) {
    const loader =
      node.text === "require" ||
      node.text === "createRequire" ||
      node.text === "getBuiltinModule" ||
      createRequireNames.has(node.text);
    if (!loader) {
      return false;
    }
    const named =
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      ((ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isExportSpecifier(parent) ||
        ts.isPropertyAssignment(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isMethodSignature(parent)) &&
        (parent as { name?: ts.Node }).name === node) ||
      (ts.isImportSpecifier(parent) && parent.propertyName === node) ||
      (ts.isBindingElement(parent) && parent.propertyName === node) ||
      ts.isTypeReferenceNode(parent) ||
      ts.isTypeQueryNode(parent) ||
      ts.isQualifiedName(parent);
    if (named) {
      return false;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      return node.text !== "require" || !["resolve", "main"].includes(parent.name.text);
    }
  } else if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text !== "getBuiltinModule" && node.name.text !== "createRequire") {
      return false;
    }
  } else {
    return false;
  }
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node) {
    return false;
  }
  return !ts.isTypeOfExpression(parent);
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) {
    return true;
  }
  const clause = node.exportClause;
  if (clause !== undefined && ts.isNamedExports(clause)) {
    return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
  }
  return false;
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) {
    // `import "node:net"` for side effects only — very much a runtime import.
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  if (clause.name) {
    return false; // a default import binding is a value
  }
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamedImports(bindings)) {
    // Mixed `import { type Socket, createConnection }` counts as a value
    // import unless every single binding is type-only.
    return bindings.elements.every((element) => element.isTypeOnly);
  }
  return false;
}

/**
 * True when this identifier is a *use* of the global, not something that
 * merely shares its name — a property (`this.fetch`), a declaration name,
 * or an object-literal key.
 */
function isGlobalReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) {
    return true;
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return false;
  }
  // `x: Function` names a type; no code runs.
  if (ts.isTypeReferenceNode(parent)) {
    return false;
  }
  if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node) {
    return false;
  }
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isImportSpecifier(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  return true;
}

const ANNOTATION_PATTERN =
  /network-policy:\s*(loopback-listener|loopback|configured-messenger-endpoint)\b/;

/** Reads the file-level annotation — half of the double opt-out. */
export function readAnnotation(source: string): DestinationClass | null {
  const match = ANNOTATION_PATTERN.exec(source);
  return match ? (match[1] as DestinationClass) : null;
}

/** The workspace's package.json files, as `collectWorkspace` reads them. */
export interface Workspace {
  /** The package.json of each of the workspace's own packages → the name it gives. */
  readonly packages: ReadonlyMap<string, string>;
  /** Every dependency a package.json of the workspace declares, the root's included. */
  readonly dependencies: readonly WorkspaceDependency[];
}

export interface WorkspaceDependency {
  /** The package.json that declares it. */
  readonly file: string;
  readonly name: string;
  /** The version spec as written: `workspace:*`, `^1.2.0`, `npm:other@1`, … */
  readonly spec: string;
}

export interface CheckInput {
  /** Repo-relative path → file contents, for every non-test source file. */
  readonly files: ReadonlyMap<string, string>;
  readonly policy: NetworkPolicy;
  /** The workspace's package.json files; its own packages are first-party (`ScanOptions`). */
  readonly workspace?: Workspace;
}

/** The npm scope of the workspace's own packages. */
const FIRST_PARTY_SCOPE = "@tdsp/";

/**
 * The workspace's packages that the scan may take for first-party: in the `@tdsp/` scope,
 * and linked by every package.json that depends on one. package.json files are not the CI
 * role's, and pnpm links a workspace package only for the `workspace:` protocol: a package
 * named `axios`, or a `@tdsp/` name with a version range, would let an import resolve to
 * the package from npm and pass as first-party. Each such case is a violation, and the name
 * is not first-party, so an import of it needs an entry under `packages`.
 */
function firstPartyPackages(workspace: Workspace, violations: string[]): Set<string> {
  const names = new Set<string>();
  for (const [file, name] of workspace.packages) {
    if (name.startsWith(FIRST_PARTY_SCOPE)) {
      names.add(name);
    } else {
      violations.push(
        `${file}: names its package "${name}", outside the ${FIRST_PARTY_SCOPE} scope, so netcheck does not take it for first-party`,
      );
    }
  }
  const refused = new Set<string>();
  for (const { file, name, spec } of workspace.dependencies) {
    if (names.has(name) && !spec.startsWith("workspace:")) {
      violations.push(
        `${file}: depends on "${name}" as "${spec}", not with workspace:, so pnpm may install it from npm — netcheck takes it for first-party only when every dependency on it uses workspace:`,
      );
      refused.add(name);
    }
  }
  return new Set([...names].filter((name) => !refused.has(name)));
}

/**
 * Returns a human-readable violation for every way the two halves of the
 * double opt-out can fail to line up. An empty array means the promise
 * holds as far as static analysis can tell.
 */
export function checkPolicy({
  files,
  policy,
  workspace = { packages: new Map(), dependencies: [] },
}: CheckInput): string[] {
  const violations: string[] = [];
  const grantsByFile = new Map<string, PolicyGrant>();
  const firstParty = firstPartyPackages(workspace, violations);
  const packages = checkPackages(policy, firstParty, violations);
  const imported = new Set<string>();

  for (const grant of policy.grants) {
    if (grantsByFile.has(grant.file)) {
      violations.push(`${grant.file}: listed twice in network-policy.json`);
    }
    grantsByFile.set(grant.file, grant);

    if (!DESTINATION_CLASSES.includes(grant.destination)) {
      violations.push(`${grant.file}: unknown destination "${grant.destination}"`);
    }
    if (!grant.reason || grant.reason.trim().length < 20) {
      violations.push(
        `${grant.file}: needs a real written justification, not "${grant.reason ?? ""}"`,
      );
    }
    // Zone rules outrank whatever the entry claims for itself.
    if (ZERO_NETWORK_PREFIXES.some((prefix) => grant.file.startsWith(prefix))) {
      violations.push(
        `${grant.file}: is in a zero-network package (Zone A) and can never be granted network access`,
      );
    }
    if (
      grant.file.startsWith(ZONE_A_PREFIX) &&
      grant.destination === "configured-messenger-endpoint"
    ) {
      violations.push(
        `${grant.file}: is Zone A and may only reach loopback, never a messenger endpoint directly`,
      );
    }
    if (grant.file.startsWith(ZONE_A_PREFIX) && grant.zone !== "A") {
      violations.push(`${grant.file}: is under packages/ and must be declared zone "A"`);
    }
    if (!files.has(grant.file)) {
      violations.push(
        `${grant.file}: has a policy entry but no such scanned source file — remove the stale entry`,
      );
    }
  }

  for (const [file, source] of files) {
    const scanned = scanSource(source, file, { packages, firstParty, imported });
    for (const finding of scanned.filter((f) => f.unreadable)) {
      violations.push(
        `${file}: line ${finding.line} uses ${finding.api}, which no scan or reviewer can read — name the global or the module literally`,
      );
    }
    for (const finding of scanned.filter((f) => f.unlisted)) {
      violations.push(
        `${file}: line ${finding.line} uses ${finding.api}, which the "packages" of network-policy.json do not list — whether it reaches the network has to be read and recorded there first`,
      );
    }
    const findings = scanned.filter((f) => !f.unreadable && !f.unlisted);
    const grant = grantsByFile.get(file);
    const annotation = readAnnotation(source);

    if (findings.length === 0) {
      if (grant) {
        violations.push(
          `${file}: has a policy entry but uses no network primitive — remove the stale entry`,
        );
      }
      continue;
    }

    const used = [...new Set(findings.map((f) => f.api))].sort().join(", ");
    if (!grant && !annotation) {
      violations.push(
        `${file}: uses ${used} with neither an annotation nor a network-policy.json entry (lines ${findings.map((f) => f.line).join(", ")})`,
      );
      continue;
    }
    if (!grant) {
      violations.push(
        `${file}: is annotated "${annotation}" but has no network-policy.json entry — both halves are required`,
      );
      continue;
    }
    if (!annotation) {
      violations.push(
        `${file}: has a network-policy.json entry but no "network-policy:" annotation at the code site — both halves are required`,
      );
      continue;
    }
    if (annotation !== grant.destination) {
      violations.push(
        `${file}: annotation says "${annotation}" but network-policy.json says "${grant.destination}" — the two halves must agree`,
      );
    }
  }

  for (const name of packages.keys()) {
    if (!imported.has(name)) {
      violations.push(
        `${name}: has a "packages" entry but no scanned source file imports it — remove the stale entry`,
      );
    }
  }

  return violations;
}

/**
 * Checks the `packages` of the policy and returns them as a scan reads them. An entry the
 * list cannot hold is reported and left out, so the imports it would cover fail as unlisted.
 */
function checkPackages(
  policy: NetworkPolicy,
  firstParty: ReadonlySet<string>,
  violations: string[],
): Map<string, PackageKind> {
  const packages = new Map<string, PackageKind>();
  if (!Array.isArray(policy.packages)) {
    violations.push(
      'network-policy.json: has no "packages" list, so every npm package the code imports fails as unlisted',
    );
    return packages;
  }
  for (const entry of policy.packages) {
    const problems: string[] = [];
    if (packages.has(entry.name)) {
      problems.push("listed twice in the packages of network-policy.json");
    }
    if (!PACKAGE_KINDS.includes(entry.kind)) {
      problems.push(`unknown kind "${entry.kind}", neither network nor network-free`);
    }
    if (!entry.reason || entry.reason.trim().length < 20) {
      problems.push(`needs a real written justification, not "${entry.reason ?? ""}"`);
    }
    const bare = entry.name.replace(/^node:/, "");
    if (entry.name.startsWith("node:") || BUILTINS.has(bare)) {
      problems.push("is one of Node's builtins, which netcheck's own list decides");
    }
    if (/^\.{0,2}\//.test(entry.name)) {
      problems.push("is a path, first-party code the scan reads itself");
    }
    if (firstParty.has(packageName(entry.name))) {
      problems.push("is the workspace's own package, whose source the scan reads itself");
    }
    if (entry.kind === "network-free" && isForbiddenPackage(bare)) {
      problems.push("reaches the network whatever the entry says");
    }
    for (const problem of problems) {
      violations.push(`${entry.name}: ${problem}`);
    }
    if (problems.length === 0) {
      packages.set(entry.name, entry.kind);
    }
  }
  return packages;
}

/** Source globs the scanner covers. Tests are excluded — see the module comment. */
export const SOURCE_GLOBS = [
  "packages/*/src/**/*.ts",
  "bridges/*/src/**/*.ts",
  "infra/*/**/*.ts",
  "tools/**/*.ts",
];

export function collectSourceFiles(repoRoot: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const glob of SOURCE_GLOBS) {
    for (const relative of globSync(glob, { cwd: repoRoot })) {
      const path = relative.split("\\").join("/");
      if (path.endsWith(".test.ts") || path.endsWith(".bench.ts") || path.includes("/dist/")) {
        continue;
      }
      files.set(path, readFileSync(`${repoRoot}/${path}`, "utf8"));
    }
  }
  return files;
}

/** The package.json files of the workspace's own packages, whose source the scan reads. */
export const PACKAGE_GLOBS = ["packages/*/package.json", "bridges/*/package.json"];

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/** Reads the workspace's package.json files: the root's and those of its own packages. */
export function collectWorkspace(repoRoot: string): Workspace {
  const packages = new Map<string, string>();
  const dependencies: WorkspaceDependency[] = [];
  const files = [
    "package.json",
    ...PACKAGE_GLOBS.flatMap((glob) => globSync(glob, { cwd: repoRoot })),
  ];
  for (const relative of files) {
    const file = relative.split("\\").join("/");
    const manifest = JSON.parse(readFileSync(`${repoRoot}/${file}`, "utf8")) as Record<
      string,
      unknown
    >;
    if (file !== "package.json" && typeof manifest.name === "string") {
      packages.set(file, manifest.name);
    }
    for (const field of DEPENDENCY_FIELDS) {
      const declared = manifest[field];
      if (declared !== null && typeof declared === "object") {
        for (const [name, spec] of Object.entries(declared)) {
          dependencies.push({ file, name, spec: String(spec) });
        }
      }
    }
  }
  return { packages, dependencies };
}

export function main(repoRoot: string): number {
  const policy = JSON.parse(
    readFileSync(`${repoRoot}/network-policy.json`, "utf8"),
  ) as NetworkPolicy;
  const files = collectSourceFiles(repoRoot);
  const violations = checkPolicy({
    files,
    policy,
    workspace: collectWorkspace(repoRoot),
  });

  if (violations.length > 0) {
    console.error(`netcheck: ${violations.length} network-egress policy violation(s):\n`);
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    console.error(
      "\nEvery file that opens a network connection needs BOTH a `network-policy:` annotation\n" +
        "at the code site AND a justified entry in network-policy.json. See\n" +
        "docs/network-policy.md.\n",
    );
    return 1;
  }
  console.log(`netcheck: ${files.size} source files scanned, network-egress policy holds.`);
  return 0;
}
