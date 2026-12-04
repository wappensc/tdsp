import { readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { scanSource } from "./netcheck.ts";

/**
 * tools/network-modules.json is the one list of network modules that netcheck and
 * depcruise both read (docs/network-policy.md). These tests hold both checks to it, so that
 * neither can fall back to a list of its own.
 */
const require = createRequire(import.meta.url);

interface Rule {
  readonly name: string;
  readonly to: { readonly path?: string; readonly pathNot?: string };
}

const modules = JSON.parse(
  readFileSync(new URL("./network-modules.json", import.meta.url), "utf8"),
) as {
  builtins: { networkFree: string[]; runCode: string[] };
  packages: { network: { name: string; reason: string }[] };
};
const policy = JSON.parse(
  readFileSync(new URL("../network-policy.json", import.meta.url), "utf8"),
) as { packages: { name: string; kind: string }[] };
const depcruise = require("../.dependency-cruiser.cjs") as { forbidden: Rule[] };

function rule(name: string): Rule {
  const found = depcruise.forbidden.find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`.dependency-cruiser.cjs has no rule ${name}`);
  }
  return found;
}

const builtins = [...new Set(builtinModules.map((name) => name.replace(/^node:/, "")))];
const networkFree = new Set(modules.builtins.networkFree);
const networkPackages = [
  ...modules.packages.network.map((entry) => entry.name),
  ...policy.packages.filter((entry) => entry.kind === "network").map((entry) => entry.name),
];

describe("depcruise reads the network modules from tools/network-modules.json", () => {
  // depcruise names a core module without `node:`, unless it exists only with the prefix.
  const allowed = (name: string) =>
    new RegExp(rule("no-network-builtins-in-packages").to.pathNot ?? "^$").test(name);

  it("refuses every builtin of this Node that the list does not call network-free", () => {
    const refused = builtins.filter((name) => !networkFree.has(name));
    expect(refused).toContain("dns");
    for (const name of refused) {
      expect(allowed(name), name).toBe(false);
      expect(allowed(`node:${name}`), `node:${name}`).toBe(false);
    }
  });

  it("allows every builtin the list calls network-free, with and without node:", () => {
    for (const name of networkFree) {
      expect(allowed(name), name).toBe(true);
      expect(allowed(`node:${name}`), `node:${name}`).toBe(true);
    }
  });

  it("refuses every package netcheck knows and every one the policy marks network", () => {
    const refused = (path: string) =>
      new RegExp(rule("no-network-packages-in-packages").to.path ?? "(?!)").test(path);
    expect(networkPackages).toContain("ws");
    for (const name of networkPackages) {
      expect(refused(name), name).toBe(true);
      expect(refused(`${name}/sub`), `${name}/sub`).toBe(true);
      expect(refused(`node_modules/.pnpm/x@1/node_modules/${name}/index.js`), name).toBe(true);
    }
    expect(refused("node_modules/.pnpm/yjs@13/node_modules/yjs/dist/yjs.cjs")).toBe(false);
    expect(refused("wsx")).toBe(false);
  });
});

describe("depcruise reads the packages network-policy.json marks network", () => {
  it("refuses a package that only the policy marks network", () => {
    // Evaluates the config afresh against a policy whose one `network` entry is in no other
    // list, so that only reading the policy can refuse it.
    const policyPath = require.resolve("../network-policy.json");
    const configPath = require.resolve("../.dependency-cruiser.cjs");
    const saved = require.cache[policyPath];
    delete require.cache[configPath];
    require.cache[policyPath] = {
      id: policyPath,
      filename: policyPath,
      loaded: true,
      exports: {
        grants: [],
        packages: [{ name: "policy-only-lib", kind: "network", reason: "Fixture." }],
      },
    } as NodeJS.Module;
    try {
      const fresh = require(configPath) as { forbidden: Rule[] };
      const path = fresh.forbidden.find((r) => r.name === "no-network-packages-in-packages")?.to
        .path;
      expect(modules.packages.network.map((entry) => entry.name)).not.toContain("policy-only-lib");
      expect(new RegExp(path ?? "(?!)").test("policy-only-lib")).toBe(true);
      expect(
        new RegExp(rule("no-network-packages-in-packages").to.path ?? "(?!)").test(
          "policy-only-lib",
        ),
      ).toBe(false);
    } finally {
      if (saved === undefined) {
        delete require.cache[policyPath];
      } else {
        require.cache[policyPath] = saved;
      }
      delete require.cache[configPath];
    }
  });
});

describe("netcheck reads the same lists", () => {
  it("finds every package of the list, and lets every network-free builtin pass", () => {
    for (const entry of modules.packages.network) {
      expect(scanSource(`import x from "${entry.name}";`), entry.name).toEqual([
        { line: 1, api: `import "${entry.name}"` },
      ]);
    }
    for (const name of networkFree) {
      expect(scanSource(`import x from "node:${name}";`), name).toEqual([]);
    }
  });

  it("gives every package of the list a reason", () => {
    for (const entry of modules.packages.network) {
      expect(entry.reason.trim().length, entry.name).toBeGreaterThanOrEqual(20);
    }
  });
});
