import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Checks that the native binaries an npm package downloads at install time are the ones
 * `tools/native-binaries.json` pins. `@matrix-org/matrix-sdk-crypto-nodejs` fetches its `.node`
 * file from a GitHub release in a postinstall script, and checks no hash; the lock's
 * `integrity` covers only the npm tarball, and the release is not immutable, so a replaced
 * asset would reach CI and the Matrix bridge unseen. CI runs this right after every install
 * and rebuild, before anything loads the binary.
 *
 * Every `.node` file in the package's directory needs a pin for the installed version, and
 * the file has to hash to it: a file without a pin fails, so a platform nobody pinned fails
 * rather than passes. A package with no `.node` file fails too, since the download did not
 * happen. The file lives in tools/, which only the CI role may change (.github/CODEOWNERS).
 */

export interface NativePin {
  /** The workspace directory whose dependency it is, relative to the repository root. */
  readonly importer: string;
  readonly version: string;
  /** SHA-256, lowercase hex, by file name. */
  readonly sha256: Readonly<Record<string, string>>;
}

export type NativePins = Readonly<Record<string, NativePin>>;

export interface InstalledPackage {
  readonly version: string;
  /** The `.node` files in the package's directory, by name, with their contents. */
  readonly binaries: ReadonlyMap<string, Uint8Array>;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function checkNativeBinaries(
  pins: NativePins,
  installed: (name: string, pin: NativePin) => InstalledPackage | undefined,
): string[] {
  const problems: string[] = [];
  for (const [name, pin] of Object.entries(pins)) {
    const found = installed(name, pin);
    if (found === undefined) {
      problems.push(`${name}: not installed for ${pin.importer}`);
      continue;
    }
    if (found.version !== pin.version) {
      problems.push(
        `${name}: installed ${found.version}, pinned ${pin.version}; the CI role pins the new version's binaries first`,
      );
      continue;
    }
    if (found.binaries.size === 0) {
      problems.push(`${name}: no native binary in the package; its download did not happen`);
    }
    for (const [file, bytes] of found.binaries) {
      const expected = pin.sha256[file];
      const actual = sha256Hex(bytes);
      if (expected === undefined) {
        problems.push(`${name}@${found.version}: ${file} has no pinned SHA-256 (it is ${actual})`);
      } else if (actual !== expected) {
        problems.push(
          `${name}@${found.version}: ${file} has SHA-256 ${actual}, pinned ${expected}`,
        );
      }
    }
  }
  return problems;
}

/** The package as `importer` resolves it, with every `.node` file at the top of its directory. */
export function readInstalled(
  repoRoot: string,
  name: string,
  pin: NativePin,
): InstalledPackage | undefined {
  const require = createRequire(path.join(repoRoot, pin.importer, "package.json"));
  let manifestPath: string;
  try {
    manifestPath = require.resolve(`${name}/package.json`);
  } catch {
    return undefined;
  }
  const dir = path.dirname(manifestPath);
  const { version } = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
  const binaries = new Map<string, Uint8Array>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".node")) {
      binaries.set(entry.name, readFileSync(path.join(dir, entry.name)));
    }
  }
  return { version, binaries };
}

export function main(repoRoot: string): number {
  const pins = JSON.parse(
    readFileSync(path.join(repoRoot, "tools/native-binaries.json"), "utf8"),
  ) as NativePins;
  const problems = checkNativeBinaries(pins, (name, pin) => readInstalled(repoRoot, name, pin));
  if (problems.length > 0) {
    console.error(`native-binary-check: ${problems.length} problem(s):`);
    for (const problem of problems) {
      console.error(`  - ${problem}`);
    }
    return 1;
  }
  console.log("native-binary-check: every native binary matches its pinned SHA-256.");
  return 0;
}
