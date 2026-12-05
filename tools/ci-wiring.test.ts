import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const read = (relative: string): string => readFileSync(`${repoRoot}/${relative}`, "utf8");

/**
 * The workflow keeps the properties that make its checks impossible to sidestep from a file
 * the CI role does not own (.github/CODEOWNERS, CONTRIBUTING.md): every check in the blocking
 * job is invoked directly rather than through a package.json script, the jobs that need a
 * local server prove afterwards that their tests ran rather than skipped, and nothing is
 * advisory.
 */
describe("the CI workflow cannot be sidestepped from outside the CI role's files", () => {
  it("calls no package.json script in the blocking job", () => {
    const runLines = job("ci")
      .split("\n")
      .filter((line) => /^\s+(- )?run:/.test(line));
    expect(runLines.length).toBeGreaterThan(5);
    for (const line of runLines) {
      if (line.includes("pnpm install --frozen-lockfile")) {
        continue;
      }
      expect(line, "a check must not go through a package.json script").not.toMatch(
        /pnpm run|npm run|pnpm (?!exec|install)\w/,
      );
    }
  });

  it("calls no package.json script in any job, not even to start or stop a test server", () => {
    // Every line that is not a comment, so that multi-line `run: |` blocks are read too.
    const lines = read(".github/workflows/ci.yml")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line));
    for (const name of ["matrix", "email", "network-isolation"]) {
      expect(job(name), `${name} job`).toContain(
        `docker compose -f infra/${name === "email" ? "email" : "matrix"}-testserver/docker-compose.yml up -d`,
      );
    }
    for (const line of lines) {
      expect(line, "a step must not go through a package.json script").not.toMatch(
        /pnpm run|npm run|pnpm (?!exec|install|rebuild (--recursive )?@)\w/,
      );
    }
  });

  it("runs no lifecycle script of a package.json before the network-isolation block", () => {
    const steps = job("network-isolation");
    const block = steps.indexOf("Block all non-loopback egress");
    expect(block).toBeGreaterThan(-1);
    const before = steps
      .slice(0, block)
      .split("\n")
      .filter((line) => !/^\s*#/.test(line));
    const installs = before.filter((line) => /\bpnpm install\b/.test(line));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain("--ignore-scripts");
    // Only a named dependency may be built; a bare `pnpm rebuild` would build them all.
    const rebuilds = before.filter((l) => /\bpnpm\b.*\brebuild\b/.test(l));
    expect(rebuilds).toHaveLength(1);
    for (const line of rebuilds) {
      expect(line).toMatch(
        /pnpm --config\.ignore-pnpmfile=true rebuild (--recursive )?@[\w.-]+\/[\w.-]+$/,
      );
    }
  });

  it("loads no pnpm hook file in any workflow that runs pnpm", () => {
    const workflows = readdirSync(`${repoRoot}/.github/workflows`).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    const runningPnpm = workflows.filter((file) =>
      read(`.github/workflows/${file}`)
        .split("\n")
        .some((line) => !/^\s*#/.test(line) && /\bpnpm\b/.test(line)),
    );
    expect(runningPnpm).toContain("ci.yml");
    for (const file of runningPnpm) {
      const workflow = read(`.github/workflows/${file}`);
      // Set once for the whole workflow, so that no job or step can go without it.
      expect(workflow, file).toMatch(
        /^env:\n(?: {2}.*\n)* {2}pnpm_config_ignore_pnpmfile: "true"\n/m,
      );
      expect(
        workflow.match(/pnpm_config_ignore_pnpmfile/g),
        `${file}: set once, not overridden`,
      ).toHaveLength(1);
      const code = workflow
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
      expect(code, `${file}: no step may name a hook file`).not.toMatch(
        /--pnpmfile|(?<![\w-])pnpmfile[=:]/,
      );
      // The flags on top, since the command line outranks configuration.
      const commands = code.split("\n").filter((line) => /\bpnpm\b/.test(line));
      const installs = commands.filter((line) => /\binstall\b/.test(line));
      const rebuilds = commands.filter((line) => /\brebuild\b/.test(line));
      expect(installs.length, file).toBeGreaterThan(0);
      for (const line of installs) {
        expect(line, file).toMatch(/\bpnpm install\b.* --ignore-pnpmfile\b/);
      }
      for (const line of rebuilds) {
        expect(line, file).toMatch(/\bpnpm --config\.ignore-pnpmfile=true rebuild\b/);
      }
    }
  });

  it("runs the pnpm version the workflow names, and no other", () => {
    const workflows = readdirSync(`${repoRoot}/.github/workflows`).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    const manifest = JSON.parse(read("package.json")) as { packageManager?: string };
    const wanted = /^pnpm@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager ?? "")?.[1];
    expect(wanted, "package.json names one exact pnpm version").toBeDefined();
    let setups = 0;
    for (const file of workflows) {
      const workflow = read(`.github/workflows/${file}`);
      const lines = workflow.split("\n");
      for (const [index, line] of lines.entries()) {
        if (!/^\s+- uses: pnpm\/action-setup@/.test(line)) continue;
        setups += 1;
        // The pin, and package.json agreeing with it: pnpm/action-setup refuses a mismatch.
        expect(lines.slice(index + 1, index + 3).join("\n"), `${file}:${index + 1}`).toMatch(
          new RegExp(`^ +with:\\n +version: ${wanted?.replace(/\./g, "\\.")}$`),
        );
      }
      const code = lines.filter((line) => !/^\s*#/.test(line));
      if (code.some((line) => /\bpnpm\b/.test(line))) {
        // pnpm stops instead of switching to the version devEngines.packageManager names.
        expect(workflow, file).toMatch(
          /^env:\n(?: {2}.*\n)* {2}pnpm_config_pm_on_fail: "error"\n/m,
        );
        expect(
          code.join("\n").match(/pm_on_fail|pm-on-fail|pmOnFail|\bwith current\b/g),
          `${file}: set once, not overridden`,
        ).toHaveLength(1);
      }
    }
    expect(setups).toBeGreaterThan(0);
  });

  it("checks the crypto library's native binary right after every install and rebuild", () => {
    const workflow = read(".github/workflows/ci.yml");
    const jobsSection = workflow.slice(workflow.indexOf("\njobs:\n"));
    const jobs = [...jobsSection.matchAll(/^ {2}([a-z0-9_-]+):\n/gm)].map((m) => m[1] ?? "");
    expect(jobs).toEqual(["ci", "matrix", "email", "network-isolation"]);
    for (const name of jobs) {
      const lines = job(name).split("\n");
      const installs = lines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /^\s+- run: pnpm .*\b(install|rebuild)\b/.test(line));
      expect(installs.length, name).toBeGreaterThan(0);
      // After the last one, since an install with --ignore-scripts downloads nothing.
      const last = installs[installs.length - 1]?.index ?? -1;
      expect(lines.slice(last + 1, last + 3).join("\n"), name).toBe(
        "      - name: The crypto library's native binary is the pinned one\n" +
          "        run: node --experimental-strip-types tools/native-binary-check-cli.ts",
      );
    }
  });

  it("proves that the Matrix and email tests ran instead of skipping", () => {
    for (const name of ["matrix", "email"]) {
      expect(job(name), `${name} job`).toContain("tools/test-run-check-cli.ts vitest-report.json");
      expect(job(name), `${name} job`).toContain("--outputFile.json=vitest-report.json");
    }
  });

  it("proves in the blocking job that every security and wire test ran", () => {
    expect(job("ci")).toContain(
      "tools/test-run-check-cli.ts vitest-report.json --require '\\.security\\.test\\.ts$' --require '\\.wire\\.test\\.ts$'",
    );
  });

  it("checks the repository's settings on every push to main, every day, and on demand", () => {
    const workflow = read(".github/workflows/repository-settings.yml");
    expect(workflow).toMatch(/push:\n\s+branches: \[main\]/);
    expect(workflow).toMatch(/schedule:\n\s+- cron:/);
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("bash .github/scripts/repo-settings-collect.sh");
    expect(workflow).toContain("tools/repo-settings-cli.ts repository-settings.collected.json");
    expect(workflow).not.toContain("continue-on-error");
  });

  it("pins every action to a commit, not to a tag that can be moved", () => {
    const workflows = readdirSync(`${repoRoot}/.github/workflows`).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    expect(workflows.length).toBeGreaterThan(1);
    for (const file of workflows) {
      const uses = read(`.github/workflows/${file}`)
        .split("\n")
        .filter((line) => /^\s+(- )?uses:/.test(line));
      expect(uses.length, file).toBeGreaterThan(0);
      for (const line of uses) {
        expect(line, file).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
      }
    }
  });

  it("has Dependabot propose new versions of the pinned actions", () => {
    const config = read(".github/dependabot.yml");
    expect(config).toContain("package-ecosystem: github-actions");
    expect(config).toMatch(/directory: \/\n/);
    expect(config, "the developer takes over its pull requests").toMatch(
      /assignees:\n\s+- wappensc-developer\n/,
    );
    expect(config, "one pull request for all of them").toMatch(
      /groups:\n\s+[\w-]+:\n\s+patterns:\n\s+- "\*"\n/,
    );
  });

  it.each(["github-actions", "npm", "docker-compose"])(
    "has Dependabot propose new versions for %s, 14 days late, to the developer",
    (ecosystem) => {
      const entry = dependabotEntries().get(ecosystem);
      expect(entry, ecosystem).toBeDefined();
      expect(entry, "a compromised release is usually withdrawn within days").toMatch(
        /\n\s+cooldown:\n\s+default-days: 14\n/,
      );
      expect(entry, "the developer takes over its pull requests").toMatch(
        /\n\s+assignees:\n\s+- wappensc-developer\n/,
      );
    },
  );

  it("reads the npm packages of the whole workspace, the development tools in one pull request", () => {
    const entry = dependabotEntries().get("npm") ?? "";
    expect(entry).toMatch(/\n\s+directory: \/\n/);
    expect(entry).toMatch(/\n\s+dependency-type: development\n/);
    expect(entry, "a distributed package gets a pull request of its own").not.toMatch(
      /dependency-type: production/,
    );
  });

  it("reads every test server's compose file, and each names its image by a tag and its digest", () => {
    const entry = dependabotEntries().get("docker-compose") ?? "";
    const servers = readdirSync(`${repoRoot}/infra`).filter((name) =>
      readdirSync(`${repoRoot}/infra/${name}`).includes("docker-compose.yml"),
    );
    expect(servers.length).toBeGreaterThan(1);
    for (const server of servers) {
      expect(entry, server).toContain(`\n      - /infra/${server}\n`);
      const images = [
        ...read(`infra/${server}/docker-compose.yml`).matchAll(/^\s+image: (\S+)\s*$/gm),
      ].map((match) => match[1] ?? "");
      expect(images.length, server).toBe(1);
      for (const image of images) {
        // The tag is what Dependabot reads and updates; the digest fixes what runs, since a
        // tag can be moved to other content. The server starts before CI blocks egress, with
        // the runner's sudo, so its image is pinned like a downloaded binary.
        expect(image, `${server}: a tag, then the digest of that tag's content`).toMatch(
          /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/,
        );
        const name = image.split(":")[0] ?? image;
        for (const file of readdirSync(`${repoRoot}/infra/${server}`).filter((f) =>
          f.endsWith(".ts"),
        )) {
          expect(
            read(`infra/${server}/${file}`),
            `${server}/${file} names the image, which an update of the compose file misses`,
          ).not.toContain(name);
        }
      }
    }
  });

  it("makes no job advisory", () => {
    expect(read(".github/workflows/ci.yml")).not.toContain("continue-on-error");
  });

  it("gives every workflow a read-only token, whatever the repository's default", () => {
    const workflows = readdirSync(`${repoRoot}/.github/workflows`).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    expect(workflows.length).toBeGreaterThan(1);
    for (const file of workflows) {
      const workflow = read(`.github/workflows/${file}`);
      expect(workflow, file).toMatch(/^permissions:\n {2}contents: read\n/m);
      expect(workflow, `${file} must not widen the token`).not.toMatch(/: write\b/);
    }
  });

  it("leaves the token off the disk after every checkout", () => {
    const workflows = readdirSync(`${repoRoot}/.github/workflows`).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    expect(workflows.length).toBeGreaterThan(1);
    for (const file of workflows) {
      const lines = read(`.github/workflows/${file}`).split("\n");
      const checkouts = lines.flatMap((line, start) =>
        /^\s+- uses: actions\/checkout@/.test(line) ? [{ start, indent: line.indexOf("-") }] : [],
      );
      expect(checkouts.length, file).toBeGreaterThan(0);
      for (const { start, indent } of checkouts) {
        // The step's own lines: those indented deeper than its `- uses:`.
        const step: string[] = [];
        for (const line of lines.slice(start + 1)) {
          if (line.trim() !== "" && line.search(/\S/) <= indent) break;
          step.push(line);
        }
        expect(step.join("\n"), `${file}, line ${start + 1}`).toMatch(
          /^\s+persist-credentials: false$/m,
        );
      }
    }
  });
});

describe("CODEOWNERS gives the CI role what decides how the checks run", () => {
  it("reads CODEOWNERS as GitHub does, so the next test means something", () => {
    expect(owners("tools/netcheck.ts")).toEqual(["@wappensc/ci"]);
    expect(owners("bridges/email-bridge/src/auth.security.test.ts")).toEqual(["@wappensc/ci"]);
    expect(owners("infra/matrix-testserver/health.ts")).toEqual(["@wappensc/ci"]);
    expect(owners("infra/email-l4/bridges.ts")).toEqual([]);
    expect(owners("README.md")).toEqual([]);
    expect(owners("packages/reconciliation/src/index.ts")).toEqual([]);
  });

  it.each([
    "pnpm-workspace.yaml",
    ".npmrc",
    "packages/reconciliation/.npmrc",
    "bridges/email-bridge/.npmrc",
    ".pnpmfile.cjs",
    ".pnpmfile.mjs",
  ])("gives %s to the CI role: pnpm's configuration can decide what runs", (path) => {
    expect(owners(path)).toEqual(["@wappensc/ci"]);
  });

  it("gives pnpm-lock.yaml to the CI role: a new version of a dependency is read again", () => {
    expect(owners("pnpm-lock.yaml")).toEqual(["@wappensc/ci"]);
    expect(owners("bridges/matrix-bridge/package.json")).toEqual([]);
  });
});

/**
 * The owners CODEOWNERS gives a repository path: those of the last pattern that matches it,
 * read as GitHub reads one (gitignore syntax: a leading or inner `/` anchors a pattern to the
 * root, a trailing `/` takes a directory's contents, `*` stays within one path segment).
 */
function owners(path: string): string[] {
  let found: string[] = [];
  for (const line of read(".github/CODEOWNERS").split("\n")) {
    const [pattern, ...names] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (pattern === undefined || pattern === "") continue;
    const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
    const directory = pattern.endsWith("/");
    const body = pattern
      .replace(/^\//, "")
      .replace(/\/$/, "")
      .split("**")
      .map((part) =>
        part
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, "[^/]*")
          .replace(/\?/g, "[^/]"),
      )
      .join(".*");
    const regex = new RegExp(
      `${anchored ? "^" : "^(?:.*/)?"}${body}${directory ? "/.*" : "(?:/.*)?"}$`,
    );
    if (regex.test(path)) found = names;
  }
  return found;
}

/** Each entry of .github/dependabot.yml's `updates`, as its text, by its package ecosystem. */
function dependabotEntries(): Map<string, string> {
  const entries = new Map<string, string>();
  for (const part of read(".github/dependabot.yml")
    .split(/\n(?= {2}- package-ecosystem: )/)
    .slice(1)) {
    const ecosystem = /^ {2}- package-ecosystem: (\S+)/.exec(part)?.[1];
    if (ecosystem !== undefined) entries.set(ecosystem, `${part}\n`);
  }
  return entries;
}

/** One job's block, from its key up to the next top-level job key. */
function job(name: string): string {
  const workflow = read(".github/workflows/ci.yml");
  const start = workflow.indexOf(`\n  ${name}:`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const nextJob = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/);
  return nextJob === -1 ? rest : rest.slice(0, nextJob + 1);
}
