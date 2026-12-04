const modules = require("./tools/network-modules.json");
const policy = require("./network-policy.json");

/** Escapes a module name for a regular expression. */
const escapeRegExp = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Node's builtins that reach no network, as depcruise names a core module: without the `node:`
 * prefix, except for a builtin that exists only with it (`node:sqlite`).
 */
const networkFreeBuiltins = `^(node:)?(${modules.builtins.networkFree.map(escapeRegExp).join("|")})$`;

/**
 * The npm packages that reach the network: those netcheck knows (tools/network-modules.json)
 * and those network-policy.json's `packages` marks `network`. depcruise matches the RESOLVED
 * path, `node_modules/.pnpm/ws@x/node_modules/ws/...`, a subpath included; a package the
 * importing package does not declare, which pnpm does not resolve, keeps its name as written.
 */
const networkPackages = [
  ...modules.packages.network.map((entry) => entry.name),
  ...(policy.packages ?? []).filter((entry) => entry.kind === "network").map((entry) => entry.name),
];
const networkPackageNames = [...new Set(networkPackages)].map(escapeRegExp).join("|");
const networkPackagePaths = `^(${networkPackageNames})(/|$)|/node_modules/(${networkPackageNames})(/|$)`;

/**
 * The transport-exclusivity rule: all document data between participants crosses one
 * MessengerPort. The engine (document-protocol), the document profile (reconciliation) and the
 * MessengerPort interface itself must not depend on a concrete adapter, and no package may open a
 * transport channel directly. Only a package's own tests and benchmarks, or an application that
 * composes the pieces, may wire a concrete adapter in.
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */
module.exports = {
  forbidden: [
    {
      name: "no-core-to-messenger-adapter",
      comment:
        "reconciliation, document-protocol and messenger-port must not depend on a concrete messenger adapter. Every adapter package is named packages/messenger-<name>, so this rule covers the mock and every real adapter, present and future, while excluding messenger-port itself, the interface every adapter implements. A package's own *.test.ts / *.bench.ts may use an adapter as a fixture.",
      severity: "error",
      from: {
        path: "^packages/(reconciliation|document-protocol|messenger-port)/",
        pathNot: "\\.(test|bench)\\.ts$",
      },
      to: {
        path: "^packages/messenger-(?!port(/|$))",
      },
    },
    {
      name: "no-network-builtins-in-packages",
      comment:
        "No package under packages/ may import one of Node's builtins that can reach the network: everything there runs in a browser and may reach nothing but a loopback bridge, and all data between participants must cross the MessengerPort. Which builtins are network-free is tools/network-modules.json, the list netcheck reads too; every other builtin, one a later Node adds included, is refused. This rule and tools/netcheck.ts overlap on purpose: an import graph sees module specifiers a source scan could misread, and the scanner sees ambient globals (fetch, WebSocket, ...) an import graph cannot.",
      severity: "error",
      from: {
        path: "^packages/",
        pathNot: "\\.(test|bench)\\.ts$",
      },
      to: {
        dependencyTypes: ["core"],
        pathNot: networkFreeBuiltins,
      },
    },
    {
      name: "no-network-packages-in-packages",
      comment:
        "No package under packages/ may import an npm package that can reach the network: those tools/network-modules.json names and those network-policy.json's packages marks network, the lists netcheck reads too.",
      severity: "error",
      from: {
        path: "^packages/",
        pathNot: "\\.(test|bench)\\.ts$",
      },
      to: {
        path: networkPackagePaths,
      },
    },
    {
      name: "no-circular",
      comment: "a dependency cycle between packages makes the module boundaries meaningless.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "types", "node", "default"],
    },
    doNotFollow: {
      path: "node_modules",
    },
  },
};
