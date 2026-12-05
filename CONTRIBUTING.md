# Contributing

Thank you for looking. Issues and pull requests are welcome — a question about the
specification, a report that the reference implementation deviates from it, or a second
implementation checking the published test vectors are all useful.

Security issues go through [SECURITY.md](SECURITY.md), not a public issue.

## Roles, and how a change reaches `main`

Three roles, each a team of the `wappensc` organization:

| Role | May |
| --- | --- |
| **developers** | change code, documentation, the specification's prose and ordinary tests; merge their own pull request once the checks are green |
| **ci** | change what decides whether and how the code is checked (below), and approve such a change made by anyone else; create a release tag ([docs/versioning.md](docs/versioning.md)). Its own changes go through a pull request like everyone's, approved by the team's other member |
| **admins** | administer the repository; in an emergency, bypass the rules |

Nothing reaches `main` by a direct push, and nothing without green checks. A change goes
through a pull request, which a developer merges themselves — no reviewer needed — as soon
as the four CI jobs pass:

```sh
git switch -c my-change            # work, commit
git push -u origin my-change
gh pr create --fill
gh pr merge --auto --squash        # merges by itself once the checks are green
```

A pull request that touches a file the CI role owns additionally waits for an approval by
`@wappensc/ci` ([.github/CODEOWNERS](.github/CODEOWNERS)). That is what makes the checks
impossible to sidestep from a developer's change: the workflows run the version of
themselves that the pull request contains, so without that approval a pull request could
simply weaken its own checks.

**Owned by the CI role:**

- the workflows and CODEOWNERS itself (`.github/`);
- the checks and their configuration: `tools/`, `vitest.config.ts`, `tsconfig*.json`,
  `biome.json`, `.dependency-cruiser.cjs`, `network-policy.json`, `license-policy.json`,
  `.nvmrc`;
- **pnpm's configuration**: `pnpm-workspace.yaml`, `.npmrc` wherever it is, and
  `.pnpmfile.*`. Their settings can decide what runs when pnpm runs (a hook file,
  `nodeOptions`, `scriptShell`, the Node version), and the network-isolation job runs pnpm
  before its egress block goes up. The pnpm version CI runs is the one the workflow names;
  `packageManager` in package.json has to agree with it, so a pnpm update needs the CI role;
- the **lock**, `pnpm-lock.yaml`: which version of each dependency is installed. The
  network-isolation job builds a native module from it before its egress block goes up, and
  `network-policy.json` and `license-policy.json` name packages, not versions, so the CI
  role reads a new version again. A dependency's range in a `package.json` stays a
  developer's; changing it changes the lock, which then waits for the CI role;
- the **local test servers** the CI jobs start: `infra/matrix-testserver/` and
  `infra/email-testserver/`. The workflow calls them directly rather than through
  `pnpm run matrix:up` / `email:up`, because they run before the network-isolation job's
  egress block goes up;
- the **security tests**, `*.security.test.ts`: authorization and control state, PGP and
  identity, integrity of what a bridge receives, credentials kept out of git, the loopback
  boundary, TLS, logging. A security test depends only on the code it tests and on helpers
  inside its own file, so nothing it relies on can change outside it;
- the **wire**: `wire/`, the published test vectors, and the wire tests,
  `*.wire.test.ts` ([docs/testing.md](docs/testing.md), "Wire compatibility").

What the CI jobs prove besides the tests themselves: every check is called directly, not
through a `package.json` script; nothing a developer owns runs before the network-isolation
job's egress block — no script, and no lifecycle script at install, where only the native
module the suite needs is built, by name; the native binary that build or any install
downloads is the one `tools/native-binaries.json` pins; the tests that need Synapse or
Greenmail actually ran, none of them skipped; every security and wire test ran and passed
(`tools/test-run-check.ts`).

All of this rests on settings that live on GitHub — who is in which team, what `main`
accepts, who may bypass it. They are listed, and checked automatically and by hand, in
[docs/repository-settings.md](docs/repository-settings.md).

The test *content* of ordinary tests stays a developer's responsibility: a developer can
weaken a functional test, and review of the change is the only guard against that. What a
developer cannot weaken is the machinery above.

### A license outside the policy

`pnpm run licenses:check` accepts `MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`,
`BSD-3-Clause` and `ISC`, and a choice of licenses when one option is among them. Any other
license — copyleft, commercial, unknown, or none — fails the check until the CI role adds
an approval for that one package, under that exact license, with the reason, to
`license-policy.json` ([THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)).

### A dependency that downloads a native binary

`@matrix-org/matrix-sdk-crypto-nodejs` fetches its `.node` file from a GitHub release in a
postinstall script and checks no hash. The lock's `integrity` covers only the npm tarball,
and the release can be changed after it is published (#164). So every CI job runs
`tools/native-binary-check-cli.ts` right after its install or rebuild, before anything loads
the binary: it fails unless the installed version is the one `tools/native-binaries.json`
names and every `.node` file in the package hashes to the SHA-256 pinned for it there.

- An update of the package fails CI until the CI role pins the new version's binaries in the
  same pull request: their SHA-256, compared with the digest GitHub shows for the release
  asset and with a download of one's own.
- CI checks `linux-x64-gnu`; `darwin-arm64` is pinned too, so a developer on that platform can
  run the check locally. An installation on any other platform is not checked, and the check
  fails there for want of a pin.

### A change to the wire

When `tools/wire-lock.wire.test.ts` fails, the wire changed: the bytes a frame, an
invitation or a binding's message would have, a constant sender and receiver agree on, or
the text of a normative wire section of the specification or of a binding document — a
section or document the lock newly covers, or no longer covers, included. The report names
the kind:

| Kind | What changed | The specification's version | Accept with |
| --- | --- | --- | --- |
| **incompatible** | a frozen entry changed or was removed, or a constant or version | the next major, `2.0` — and the wire version with it (§14, VER-1) | `pnpm run wire:lock -- --accept incompatible` |
| **addition** | only new entries (a new frame kind, a new profile) | the next minor, `1.1` | `pnpm run wire:lock -- --accept addition` |
| **specification** | a wire section's text, with every byte the same | unchanged or the next patch, `1.0.1`, for an editorial change or a clarification; the next minor, `1.1`, for a new requirement | `pnpm run wire:lock -- --accept specification` |

Only the CI role may run the acceptance: it rewrites `wire/wire-lock.json`, and refuses when
the specification's version (its header line) does not match the kind. Within a version,
a frozen entry is never changed: an incompatible change adds a new file for the new
version (`wire/frames-v2.json`) and leaves the old one as it was. A draft of a version is
no release: an incompatible change of the draft names a new marker (VER-3) and replaces the
draft's files, since no engine reads an earlier marker.

### A Dependabot pull request

Dependabot (`.github/dependabot.yml`) proposes new versions, each at least 14 days after its
release, and assigns the pull request to a developer:

- the workflows' **actions**, all of them in one pull request;
- the **npm packages** of the workspace: the development tools in one pull request, each
  package the bridges distribute in one of its own;
- the **images of the local test servers**, `infra/matrix-testserver/` and
  `infra/email-testserver/`, one pull request for each. Each image is named by a tag and its
  digest, and Dependabot updates both.

Each of them touches a file the CI role owns (`.github/`, `pnpm-lock.yaml`, `infra/`), so it
waits for `@wappensc/ci`. The developer it is assigned to:

1. reads the release notes of every version each update in it skips, and writes what changed
   into a comment on the pull request: breaking changes, and defaults that are now different —
   for an action in particular how it handles the token and credentials, what it caches, and
   what it downloads or runs; for an npm package whether it now opens a connection, runs a
   script at install or downloads a binary, and its license; for an image what the server now
   does differently with the configuration the tests generate;
2. makes the adjustments the update needs, in the same pull request: for a distributed npm
   package `third-party-licenses.json` and `pnpm run licenses:generate`, without which
   `licenses:check` fails;
3. runs the tests the update reaches beyond `pnpm run ci`, and says which: the L2 tests for
   the Matrix crypto library, a mail library or a test server's image (docs/testing.md);
4. recommends merging, adjusting or closing it, and mentions `@wappensc/ci` in that comment.

The mention is the CI role's signal that the assessment is done. The CI role checks the
security-relevant points itself, then approves or rejects.

## The specification and the implementation

[SPECIFICATION.md](SPECIFICATION.md) is normative; the code follows it. A change to the
wire, to a requirement or to a binding changes the specification first, in the same pull
request, and keeps to §14 (versioning). When the code cites a requirement ID, the ID must
exist (`pnpm run requirement-ids` checks the code, the docs and `network-policy.json`; a
citation written "1.x XXX-n" names an earlier version's on purpose); when a requirement
changes, the tests that cite it change too.

[CONFORMANCE.md](CONFORMANCE.md) says what is verified. A change that verifies something
new — or finds that a claim there no longer holds — updates it.

**The Swift checker.** [conformance/swift-checker/](conformance/swift-checker/) reads the
published vectors as a second reading of the text; no CI job runs it. A pull request that
changes SPECIFICATION.md, `bindings/` or the published vectors (`wire/` and the
`test-vectors/` directories) runs it on its head and states in its description whether it ran,
and with what result — the line per file, "N passed, 0 failed", so that a file that shrank
shows:

```sh
swift run --package-path conformance/swift-checker tdsp-checker   # exits 1 if any vector fails
swift test --package-path conformance/swift-checker               # its own tests, below
```

`swift test` adds a least number of vectors per file and known answers for its primitives. It
needs XCTest, which comes with Xcode, not with the Command Line Tools alone: where
`xcode-select` points to those, prefix it with
`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`. Run both in the checkout under
review, and never copy `.build` between checkouts: the checker finds the vectors from where it
was compiled. A new draft marker fails every file until `Sources/TDSPChecker/Edition.swift`
names it.

Where it passes, the pull request moves the commit that CONFORMANCE.md's paragraph on the
checker names to its own head, with its number. Where it fails, the pull request brings the
checker along where that is small — as its README says, from the documents only, without
reading the reference implementation's code — or else that paragraph says which vectors it no
longer passes, rather than that it passes every vector. Before a release tag, it runs once more
on the release commit, and the result is stated before the tag
([docs/versioning.md](docs/versioning.md)).

[CHANGELOG.md](CHANGELOG.md) says what changed from release to release. A pull request that
changes the specification or the wire, the exports or options of a package, what a bridge
offers, or behaviour an application can notice adds a line under "Unreleased", with its
number; one that changes none of that does not.

## Before you open a pull request

```sh
pnpm run ci           # lint, dependency rules, network policy, licenses, typecheck, tests
git diff --check
```

- **Tests.** Behaviour changes come with a test that would fail without them. A change
  touching authorization, convergence, the transport contract or the network policy needs
  a test that fails if that property regresses. Tests needing a local server or a real
  account are described in [docs/testing.md](docs/testing.md); say in the pull request
  which levels you ran.
- **Network.** Adding a network connection anywhere needs both halves of the double
  opt-out, and a reason ([docs/network-policy.md](docs/network-policy.md)). Run
  `pnpm run verify:network`.
- **Dependencies.** Record a new or updated distributed dependency in
  `third-party-licenses.json` and run `pnpm run licenses:generate`. A license outside the
  policy needs the CI role's approval (above). A package that a package, bridge, tool or
  test infrastructure file imports also needs an entry under `packages` in
  `network-policy.json`, which the CI role reviews
  ([docs/network-policy.md](docs/network-policy.md)).
- **Commits.** One coherent, independently revertible change per commit; do not mix a
  refactoring with a behaviour change.
- **Never commit** credentials, access tokens, private keys, messenger account data or
  real email addresses. Everything under a `credentials/` directory is ignored for that
  reason, and tests check that it stays so.

## Style

Biome formats and lints (`pnpm run lint:fix`). Comments explain *why* — the requirement
behind a rule, the case a check exists for — rather than restating the code.

By contributing you agree that your contribution is licensed under the
[MIT License](LICENSE).
