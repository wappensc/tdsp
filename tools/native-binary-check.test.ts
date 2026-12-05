import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkNativeBinaries,
  type InstalledPackage,
  type NativePin,
  type NativePins,
  readInstalled,
  sha256Hex,
} from "./native-binary-check.ts";
import { readLockfile } from "./netcheck.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const bytes = (text: string) => new TextEncoder().encode(text);
const PIN: NativePin = {
  importer: "bridges/x",
  version: "1.0.0",
  sha256: { "lib.linux-x64-gnu.node": sha256Hex(bytes("the real one")) },
};
const check = (installed: InstalledPackage | undefined, pins: NativePins = { pkg: PIN }) =>
  checkNativeBinaries(pins, () => installed);

describe("checkNativeBinaries", () => {
  it("passes a binary that hashes to its pin", () => {
    const binaries = new Map([["lib.linux-x64-gnu.node", bytes("the real one")]]);
    expect(check({ version: "1.0.0", binaries })).toEqual([]);
  });

  it("fails a binary that was replaced", () => {
    const binaries = new Map([["lib.linux-x64-gnu.node", bytes("another one")]]);
    expect(check({ version: "1.0.0", binaries })).toEqual([
      expect.stringMatching(
        /^pkg@1\.0\.0: lib\.linux-x64-gnu\.node has SHA-256 [0-9a-f]{64}, pinned/,
      ),
    ]);
  });

  it("fails a binary nobody pinned, such as another platform's", () => {
    const binaries = new Map([["lib.darwin-arm64.node", bytes("the real one")]]);
    expect(check({ version: "1.0.0", binaries })).toEqual([
      expect.stringMatching(/lib\.darwin-arm64\.node has no pinned SHA-256/),
    ]);
  });

  it("fails another version than the pinned one, before it looks at any binary", () => {
    const binaries = new Map([["lib.linux-x64-gnu.node", bytes("the real one")]]);
    expect(check({ version: "1.0.1", binaries })).toEqual([
      expect.stringMatching(/^pkg: installed 1\.0\.1, pinned 1\.0\.0/),
    ]);
  });

  it("fails a package without a binary, and one that is not installed", () => {
    expect(check({ version: "1.0.0", binaries: new Map() })).toEqual([
      expect.stringMatching(/no native binary/),
    ]);
    expect(check(undefined)).toEqual(["pkg: not installed for bridges/x"]);
  });
});

describe("tools/native-binaries.json", () => {
  const pins = JSON.parse(
    readFileSync(`${repoRoot}/tools/native-binaries.json`, "utf8"),
  ) as NativePins;

  it("pins the version pnpm-lock.yaml resolves, with a SHA-256 for linux-x64-gnu, the platform CI runs on", () => {
    const lock = readLockfile(repoRoot);
    expect(lock.problem).toBeUndefined();
    expect(Object.keys(pins).length).toBeGreaterThan(0);
    for (const [name, pin] of Object.entries(pins)) {
      const locked = lock.dependencies.find((d) => d.importer === pin.importer && d.name === name);
      expect(locked?.version.replace(/\(.*$/, ""), name).toBe(pin.version);
      const linux = Object.keys(pin.sha256).filter((file) => file.endsWith(".linux-x64-gnu.node"));
      expect(linux, name).toHaveLength(1);
      for (const hash of Object.values(pin.sha256)) {
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it("finds the installed package and its binary where pnpm put them", () => {
    for (const [name, pin] of Object.entries(pins)) {
      const installed = readInstalled(repoRoot, name, pin);
      expect(installed?.version, name).toBe(pin.version);
      expect(installed?.binaries.size, name).toBeGreaterThan(0);
    }
  });
});
