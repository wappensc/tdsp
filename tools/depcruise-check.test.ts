import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IAvailableTranspiler, ICruiseResult } from "dependency-cruiser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Cruiser,
  coverageProblems,
  dependencyCruiser,
  listSourceFiles,
  main,
  transpilerProblems,
} from "./depcruise-check.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const repoConfig = path.join(repoRoot, ".dependency-cruiser.cjs");

const TYPESCRIPT_AVAILABLE: IAvailableTranspiler = {
  name: "typescript",
  version: ">=2.0.0 <7.0.0",
  available: true,
  currentVersion: "typescript@6.0.3",
};
/** As dependency-cruiser 18.8.0 reports TypeScript 7.0.2, which it does not support (#178). */
const TYPESCRIPT_MISSING: IAvailableTranspiler = {
  name: "typescript",
  version: ">=2.0.0 <7.0.0||>=7.1.0 <8.0.0",
  available: false,
  currentVersion: "-",
};

function resultOf(sources: readonly string[]): ICruiseResult {
  return {
    modules: sources.map((source) => ({ source })),
    summary: { totalCruised: sources.length },
  } as unknown as ICruiseResult;
}

/** A working directory holding `files` (relative path to content), removed after the run. */
function workspace(files: Record<string, string>): string {
  const directory = mkdtempSync(path.join(tmpdir(), "tdsp-depcruise-check-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
  }
  return directory;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" },
  include: ["packages/**/*", "bridges/**/*"],
});

describe("transpilerProblems", () => {
  it("accepts a TypeScript compiler dependency-cruiser supports", () => {
    expect(transpilerProblems([TYPESCRIPT_AVAILABLE])).toEqual([]);
  });

  it("refuses when dependency-cruiser supports no installed TypeScript, as with 7.0", () => {
    const [problem, ...rest] = transpilerProblems([TYPESCRIPT_MISSING]);
    expect(rest).toEqual([]);
    expect(problem).toContain("no TypeScript compiler it supports");
    expect(problem).toContain("it supports >=2.0.0 <7.0.0||>=7.1.0 <8.0.0, installed: -");
  });

  it("refuses when dependency-cruiser lists no TypeScript transpiler at all", () => {
    expect(transpilerProblems([])).toHaveLength(1);
  });
});

describe("coverageProblems", () => {
  const files = ["bridges/b/src/index.ts", "packages/a/src/index.ts"];

  it("accepts a cruise that read every source file", () => {
    expect(coverageProblems(resultOf([...files, "node:http"]), files)).toEqual([]);
  });

  it("refuses a cruise of 0 modules, and names every file it did not read", () => {
    const problems = coverageProblems(resultOf([]), files);
    expect(problems).toContain("dependency-cruiser cruised 0 modules");
    expect(problems.join("\n")).toContain("2 of 2 source files were not cruised");
    expect(problems.join("\n")).toContain("packages/a/src/index.ts");
  });

  it("refuses a cruise that left a single file out, whatever the total", () => {
    const problems = coverageProblems(resultOf(["packages/a/src/index.ts"]), files);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("1 of 2 source files were not cruised");
    expect(problems[0]).toContain("bridges/b/src/index.ts");
  });

  it("refuses when there is nothing to check", () => {
    expect(coverageProblems(resultOf([]), []).join("\n")).toContain("no source file found");
  });
});

describe("listSourceFiles", () => {
  let directory: string;
  beforeAll(() => {
    directory = workspace({
      "packages/a/src/index.ts": "",
      "packages/a/src/view.tsx": "",
      "packages/a/README.md": "",
      "packages/a/node_modules/dep/index.js": "",
      "bridges/b/src/main.mjs": "",
      "infra/x/setup.ts": "",
    });
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it("lists the TypeScript and JavaScript files of packages and bridges, without node_modules", () => {
    expect(listSourceFiles(directory)).toEqual([
      "bridges/b/src/main.mjs",
      "packages/a/src/index.ts",
      "packages/a/src/view.tsx",
    ]);
  });
});

/**
 * `main` itself, with dependency-cruiser replaced: each check has to change the exit code, so
 * that dropping one from `main` fails here even while its own function above still passes.
 */
describe("main fails closed", () => {
  let directory: string;
  const files = ["bridges/b/src/index.ts", "packages/a/src/index.ts"];
  beforeAll(() => {
    directory = workspace(Object.fromEntries(files.map((file) => [file, ""])));
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const cruiser = (
    transpilers: IAvailableTranspiler[],
    sources: readonly string[],
    exitCode = 0,
  ): Cruiser => ({
    transpilers: () => transpilers,
    cruise: () => resultOf(sources),
    report: async () => ({ output: "report", exitCode }),
  });
  const run = (stub: Cruiser): Promise<number> => main(directory, "config", stub, () => {});

  it("passes when TypeScript is supported, every file was cruised and no rule is broken", async () => {
    expect(await run(cruiser([TYPESCRIPT_AVAILABLE], files))).toBe(0);
  });

  it("fails when dependency-cruiser supports no installed TypeScript", async () => {
    expect(await run(cruiser([TYPESCRIPT_MISSING], files))).toBe(1);
  });

  it("fails when dependency-cruiser cruised 0 modules and reported no violation", async () => {
    expect(await run(cruiser([TYPESCRIPT_AVAILABLE], []))).toBe(1);
  });

  it("fails when one source file was not cruised", async () => {
    expect(await run(cruiser([TYPESCRIPT_AVAILABLE], files.slice(0, 1)))).toBe(1);
  });

  it("fails when dependency-cruiser's own report fails, as on a broken rule", async () => {
    expect(await run(cruiser([TYPESCRIPT_AVAILABLE], files, 2))).toBe(1);
  });

  it("prints dependency-cruiser's report and names the problem", async () => {
    const lines: string[] = [];
    await main(directory, "config", cruiser([TYPESCRIPT_MISSING], []), (line) => lines.push(line));
    expect(lines[0]).toBe("report");
    expect(lines.join("\n")).toContain("no TypeScript compiler it supports");
    expect(lines.join("\n")).toContain("cruised 0 modules");
  });
});

/** The real dependency-cruiser, with this repository's rules. */
describe("with dependency-cruiser and .dependency-cruiser.cjs", () => {
  let clean: string;
  let planted: string;
  beforeAll(() => {
    clean = workspace({
      "tsconfig.json": TSCONFIG,
      "packages/reconciliation/src/index.ts": 'export { value } from "./value.ts";\n',
      "packages/reconciliation/src/value.ts": "export const value = 1;\n",
      "bridges/b/src/index.ts":
        'export { value } from "../../../packages/reconciliation/src/value.ts";\n',
    });
    planted = workspace({
      "tsconfig.json": TSCONFIG,
      "packages/reconciliation/src/index.ts":
        'import { request } from "node:http";\nexport const send = request;\n',
      "bridges/b/src/index.ts": "export const value = 1;\n",
    });
  });
  afterAll(() => {
    rmSync(clean, { recursive: true, force: true });
    rmSync(planted, { recursive: true, force: true });
  });

  it("passes a clean tree, every file cruised", async () => {
    const lines: string[] = [];
    expect(await main(clean, repoConfig, dependencyCruiser, (line) => lines.push(line))).toBe(0);
    expect(lines.join("\n")).not.toContain("depcruise-check:");
  }, 60_000);

  it("fails a tree that breaks a rule, and names the rule", async () => {
    const lines: string[] = [];
    expect(await main(planted, repoConfig, dependencyCruiser, (line) => lines.push(line))).toBe(1);
    expect(lines.join("\n")).toContain("no-network-builtins-in-packages");
  }, 60_000);

  it("cruises every source file of this repository", async () => {
    const lines: string[] = [];
    const code = await main(repoRoot, repoConfig, dependencyCruiser, (line) => lines.push(line));
    expect(lines.join("\n")).not.toContain("depcruise-check:");
    expect(code).toBe(0);
  }, 120_000);
});
