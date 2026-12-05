import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IAvailableTranspiler, ICruiseResult } from "dependency-cruiser";

/**
 * Runs dependency-cruiser over `packages` and `bridges` with `.dependency-cruiser.cjs`, and
 * fails closed where dependency-cruiser itself passes without checking (#178). Without a
 * TypeScript compiler it supports, it reads no `.ts` file: it cruises 0 modules, finds no
 * violation and exits 0, so the architecture and network rules would check nothing while the
 * step stays green. Two conditions catch that, whichever way such a compiler goes missing (a
 * TypeScript update, a dependency-cruiser update that narrows what it supports, a broken
 * install):
 *
 * - dependency-cruiser has to report the `typescript` transpiler available;
 * - every source file under the cruised directories has to be among the modules it cruised.
 *
 * The second is no count with a margin: a file that is not cruised is a file no rule reads,
 * whatever the total. The violations themselves are dependency-cruiser's own, printed as its
 * `err` reporter prints them, and fail as they always did. The file lives in tools/, which only
 * the CI role may change (.github/CODEOWNERS); tools/depcruise-check.test.ts holds it to all of
 * this, and tools/ci-wiring.test.ts holds CI to calling it.
 */

/** The directories cruised, relative to the working directory, as `pnpm run depcruise` names them. */
export const CRUISED_DIRECTORIES = ["packages", "bridges"] as const;

/** The extensions dependency-cruiser reads as source here: TypeScript and JavaScript. */
const SOURCE_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

/** A problem with what dependency-cruiser could read, before any rule is applied. */
export function transpilerProblems(transpilers: readonly IAvailableTranspiler[]): string[] {
  const typescript = transpilers.find((transpiler) => transpiler.name === "typescript");
  if (typescript === undefined) {
    return ["dependency-cruiser lists no TypeScript transpiler, so it cannot read a .ts file"];
  }
  if (!typescript.available) {
    return [
      `dependency-cruiser finds no TypeScript compiler it supports (it supports ${typescript.version}, installed: ${typescript.currentVersion}), so it reads no .ts file`,
    ];
  }
  return [];
}

/**
 * The source files dependency-cruiser did not cruise. `sourceFiles` are paths relative to the
 * working directory, with `/`, as dependency-cruiser names a module's `source`.
 */
export function coverageProblems(result: ICruiseResult, sourceFiles: readonly string[]): string[] {
  const cruised = new Set(result.modules.map((module) => module.source));
  const problems: string[] = [];
  if (sourceFiles.length === 0) {
    problems.push(`no source file found under ${CRUISED_DIRECTORIES.join(", ")}: nothing to check`);
  }
  if (result.summary.totalCruised === 0) {
    problems.push("dependency-cruiser cruised 0 modules");
  }
  const missing = sourceFiles.filter((file) => !cruised.has(file));
  if (missing.length > 0) {
    const shown = missing.slice(0, 10).map((file) => `\n    ${file}`);
    const more = missing.length > 10 ? `\n    … and ${missing.length - 10} more` : "";
    problems.push(
      `${missing.length} of ${sourceFiles.length} source files were not cruised, so no rule read them:${shown.join("")}${more}`,
    );
  }
  return problems;
}

/** Every source file under the cruised directories, `node_modules` left out, relative to `cwd`. */
export function listSourceFiles(cwd: string): string[] {
  const files: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of readdirSync(path.join(cwd, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          walk(child);
        }
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        files.push(child);
      }
    }
  };
  for (const directory of CRUISED_DIRECTORIES) {
    walk(directory);
  }
  return files.sort();
}

/** What `main` needs from dependency-cruiser; a test replaces it. */
export interface Cruiser {
  transpilers(): IAvailableTranspiler[] | Promise<IAvailableTranspiler[]>;
  /** Cruises `CRUISED_DIRECTORIES` in `cwd` with the configuration file `config`. */
  cruise(cwd: string, config: string): ICruiseResult;
  /** dependency-cruiser's `err` report of `result`, and the exit code it gives it. */
  report(result: ICruiseResult): Promise<{ output: string; exitCode: number }>;
}

/** dependency-cruiser itself: its CLI for the cruise, exactly as CI ran it, and its API to report. */
export const dependencyCruiser: Cruiser = {
  async transpilers() {
    const { getAvailableTranspilers } = await import("dependency-cruiser");
    return getAvailableTranspilers();
  },
  cruise(cwd, config) {
    // The executable the package itself names for `depcruise`; its file name differs between
    // versions. The exports map has no `./package.json`, and its main entry is src/main/index.mjs.
    const main = fileURLToPath(import.meta.resolve("dependency-cruiser"));
    const packageDirectory = path.join(path.dirname(main), "..", "..");
    const manifest = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8"));
    const bin = path.join(
      packageDirectory,
      (manifest as { bin: Record<string, string> }).bin.depcruise ?? "",
    );
    const run = spawnSync(
      process.execPath,
      [bin, ...CRUISED_DIRECTORIES, "--config", config, "--output-type", "json"],
      { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
    if (run.error !== undefined) {
      throw run.error;
    }
    try {
      return JSON.parse(run.stdout) as ICruiseResult;
    } catch {
      throw new Error(
        `dependency-cruiser gave no JSON result (exit ${run.status}):\n${run.stderr}${run.stdout}`,
      );
    }
  },
  async report(result) {
    const { format } = await import("dependency-cruiser");
    const reported = await format(result, { outputType: "err" });
    return { output: String(reported.output), exitCode: reported.exitCode };
  },
};

/**
 * Checks `cwd` with the configuration file `config` (absolute, or relative to `cwd`); prints
 * dependency-cruiser's report and every problem, and returns the exit code: 0 only when
 * dependency-cruiser could read TypeScript, cruised every source file, and found no error.
 */
export async function main(
  cwd: string,
  config = ".dependency-cruiser.cjs",
  cruiser: Cruiser = dependencyCruiser,
  log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const problems = transpilerProblems(await cruiser.transpilers());
  const result = cruiser.cruise(cwd, config);
  const reported = await cruiser.report(result);
  log(reported.output.trimEnd());
  problems.push(...coverageProblems(result, listSourceFiles(cwd)));
  if (problems.length > 0) {
    log(`\ndepcruise-check: ${problems.length} problem(s) besides the rules:`);
    for (const problem of problems) {
      log(`  - ${problem}`);
    }
    return 1;
  }
  return reported.exitCode === 0 ? 0 : 1;
}
