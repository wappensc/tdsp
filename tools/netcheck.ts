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
 * A subpath matches too (`ws/lib/websocket`): it reaches the same sockets.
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

type ModuleClass = "allowed" | "network" | "unreadable";

function classifyModule(specifier: string): ModuleClass {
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
  for (const name of FORBIDDEN_PACKAGES) {
    if (bare === name || bare.startsWith(`${name}/`)) {
      return "network";
    }
  }
  return "allowed";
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
}

export interface PolicyGrant {
  readonly file: string;
  readonly zone: "A" | "B";
  readonly destination: DestinationClass;
  readonly reason: string;
}

export interface NetworkPolicy {
  readonly grants: readonly PolicyGrant[];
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

/** Finds every network primitive actually used as code in one source file. */
export function scanSource(source: string, fileName = "input.ts"): NetworkFinding[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const findings: NetworkFinding[] = [];
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const aliases = globalObjectAliases(sourceFile);
  // `globalThis`, `window.self`, `globalThis["window"]`, or a local alias of one of them.
  // The match is by name: a file's own variable called `window` or `self` counts too, and
  // renaming it is the way out, since honouring the shadowing would let a parameter
  // named `self` anywhere in the file hide `self.fetch` everywhere else.
  const isGlobalObject = (expression: ts.Expression): boolean => {
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node)) {
      return GLOBAL_OBJECTS.has(node.text) || aliases.has(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) {
      return GLOBAL_OBJECTS.has(node.name.text) && isGlobalObject(node.expression);
    }
    if (ts.isElementAccessExpression(node)) {
      const key = literalText(node.argumentExpression);
      return key !== undefined && GLOBAL_OBJECTS.has(key) && isGlobalObject(node.expression);
    }
    return false;
  };
  const isNavigator = (expression: ts.Expression): boolean => {
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node)) {
      return node.text === "navigator";
    }
    if (ts.isPropertyAccessExpression(node)) {
      return node.name.text === "navigator" && isGlobalObject(node.expression);
    }
    if (ts.isElementAccessExpression(node)) {
      return (
        literalText(node.argumentExpression) === "navigator" && isGlobalObject(node.expression)
      );
    }
    return false;
  };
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
    const kind = classifyModule(text);
    if (kind === "network") {
      findings.push({ line: lineOf(node), api: api(`"${text}"`) });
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
    // `const { fetch } = globalThis`. The renaming form `{ fetch: f }` is already a
    // reference to the name `fetch` below; a computed key cannot be read.
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      ts.isVariableDeclaration(node.parent.parent) &&
      node.parent.parent.initializer !== undefined &&
      isGlobalObject(node.parent.parent.initializer)
    ) {
      if (node.propertyName !== undefined && ts.isComputedPropertyName(node.propertyName)) {
        const key = literalText(node.propertyName.expression);
        if (key === undefined) {
          findings.push({ line: lineOf(node), api: "destructured <computed>", unreadable: true });
        } else {
          globalFinding(node, key);
        }
      } else if (node.propertyName === undefined && ts.isIdentifier(node.name)) {
        globalFinding(node, node.name.text);
      }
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

/** Variables that hold the global object, such as `const g = globalThis`. */
function globalObjectAliases(sourceFile: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  const isGlobalObjectExpression = (expression: ts.Expression): boolean => {
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node)) {
      return GLOBAL_OBJECTS.has(node.text) || aliases.has(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) {
      return GLOBAL_OBJECTS.has(node.name.text) && isGlobalObjectExpression(node.expression);
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isGlobalObjectExpression(node.initializer)
    ) {
      aliases.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return aliases;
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

export interface CheckInput {
  /** Repo-relative path → file contents, for every non-test source file. */
  readonly files: ReadonlyMap<string, string>;
  readonly policy: NetworkPolicy;
}

/**
 * Returns a human-readable violation for every way the two halves of the
 * double opt-out can fail to line up. An empty array means the promise
 * holds as far as static analysis can tell.
 */
export function checkPolicy({ files, policy }: CheckInput): string[] {
  const violations: string[] = [];
  const grantsByFile = new Map<string, PolicyGrant>();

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
    const scanned = scanSource(source, file);
    for (const finding of scanned.filter((f) => f.unreadable)) {
      violations.push(
        `${file}: line ${finding.line} uses ${finding.api}, which no scan or reviewer can read — name the global or the module literally`,
      );
    }
    const findings = scanned.filter((f) => !f.unreadable);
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

  return violations;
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

export function main(repoRoot: string): number {
  const policy = JSON.parse(
    readFileSync(`${repoRoot}/network-policy.json`, "utf8"),
  ) as NetworkPolicy;
  const files = collectSourceFiles(repoRoot);
  const violations = checkPolicy({ files, policy });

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
