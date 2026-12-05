---
title: "Network-egress policy"
summary: "Which network connections the reference implementation may open and where it may listen — loopback only for packages, tools, tests and test infrastructure, one configured messenger endpoint for a bridge — the double opt-out that allows one, the list of npm packages the code may import, the checks that enforce it, and what to check again when pnpm is updated."
read_when:
  - "Adding or changing code that opens a network connection"
  - "netcheck, depcruise, the Vitest network guard or the network-isolation job fails"
  - "A test starts a server, or the Vitest network guard refuses a listener"
  - "Changing network-policy.json or tools/network-modules.json"
  - "Adding an npm package that a package, bridge, tool or test infrastructure file imports"
  - "Updating the pnpm version CI runs"
---

# Network-egress policy

TDSP's reference implementation opens **no network connection except the ones it
declares**. The document engine and the adapters that run in a browser reach loopback
only — the local bridge, nothing else. A bridge process reaches exactly **one configured
messenger endpoint** (a homeserver, a mail server) and nothing else, plus its own
loopback listener. This file says what that promise covers, how it is enforced, and how
to change it on purpose.

It is a property of this implementation, not a requirement of the protocol: another
implementation of [SPECIFICATION.md](../SPECIFICATION.md) may be built differently. It is
stated here because the confidentiality a TDSP document has comes from the messenger it
rides on (SPECIFICATION.md §15), and a library that quietly opened a second connection
would undermine exactly that.

## Two zones

**Zone A — packages and local tooling.** Nothing here may reach anything but loopback.

| Scope | Rule |
| --- | --- |
| `packages/reconciliation`, `packages/document-protocol`, `packages/messenger-port`, `packages/messenger-mock` | **No network primitive at all.** These have no reason to touch the network in any form; a grant for one of them is refused. |
| `packages/messenger-signal`, `packages/messenger-matrix`, `packages/messenger-email` | **Loopback destinations only** — the local bridge. Each adapter refuses a bridge URL that is not a loopback address. |
| `tools/`, `infra/` | **Loopback only.** Test tooling talks to the local test servers and to local bridges; never to a real messenger. The test servers' containers publish their ports on 127.0.0.1 only — a Compose port mapping without a host address would listen on every interface of the host — and `tools/test-servers-loopback.security.test.ts` holds every Compose file of the repository to that. |

**Zone B — bridge processes** (`bridges/*`). A bridge may reach **exactly one configured
messenger endpoint**, and accept connections on its own loopback listener.

Zone B is a declared exemption, not a hidden one: Matrix and email have no local daemon a
bridge could talk to instead, so `bridges/matrix-bridge` talks to the homeserver and
`bridges/email-bridge` to the SMTP and IMAP servers directly. `bridges/signal-bridge`
opens no TCP connection at all — it speaks to `signal-cli`'s daemon over an owner-only
Unix domain socket, and `signal-cli` reaches Signal's servers as a separate program.
What the policy buys in Zone B is that the one permitted destination is declared and
everything else fails: a third-party library inside a bridge cannot quietly reach a
second host.

**Outside the policy: the workflows.** The CI workflows and the scripts beside them in
`.github/` run on GitHub's machines and talk to GitHub, as every workflow does:
`.github/scripts/repo-settings-collect.sh`, for one, asks the GitHub API how the
repository is configured ([repository-settings.md](repository-settings.md)). They are not
part of the code this policy covers, and nothing in `packages/`, `bridges/`, `tools/` or
`infra/` calls them.

## The policy file and the double opt-out

[`network-policy.json`](../network-policy.json) is the one reviewable record of every file
permitted to perform network I/O. Each entry names the file, its zone, a destination
class and a written reason. The destination classes are:

- `loopback` — may dial a loopback address (or, for the Signal bridge, a Unix socket);
- `loopback-listener` — may accept connections on loopback;
- `configured-messenger-endpoint` — may dial the one configured messenger endpoint.
  Zone B only: a file under `packages/` can never be granted it, whatever its entry says.

Allowing a file to use the network takes **two hand-written places that must agree**:

1. an annotation at the code site, in a comment near the top of the file:
   `network-policy: loopback` (or one of the other two classes);
2. a matching entry in `network-policy.json`, with its reason.

Either one alone fails the build. An annotation without an entry fails; an entry without
an annotation fails; a file with a network primitive and neither fails; an entry and an
annotation that name different classes fail. The point is that weakening the promise is
never a one-line change someone makes in passing.

### The npm packages the code imports

A package from npm can reach the network inside its own code, where no scan of this
repository looks. So `network-policy.json` also lists, under `packages`, every module from
npm that a scanned file imports, by its specifier as written, each with a kind and the
reason a reader found:

- `network` — it can reach the network: a file that imports it needs the double opt-out,
  as for `node:net`;
- `network-free` — it cannot.

An import the list does not name fails, in a file with a grant too: no one has read what
it reaches. A subpath (`pkg/sub`) is a module of its own and is listed on its own, since it
may reach what the package's main entry does not; so is a `#` import, which package.json
can map to anything. Not listed are paths, Node's builtins (netcheck's own list decides
those) and the workspace's own packages, whose source the scan reads itself;
`*.test.ts` files are not scanned, so a package only tests import needs no entry. An entry
no scanned file imports fails as stale. The packages netcheck itself knows to reach the
network (`ws`, `undici`, `nodemailer`, …, listed in
[`tools/network-modules.json`](../tools/network-modules.json)) stay a finding whatever an
entry says.

A workspace package is first-party only when its name is in the `@tdsp/` scope and every
package.json that depends on it, the root's included, does so with `workspace:`. pnpm links a
workspace package only for that protocol; with a version range it may install the package of
that name from npm instead, and package.json files are not the CI role's. A workspace package
outside the scope, or a dependency on one of its own with any other version spec, fails, and
an import of that name then needs an entry like any other package.

A package.json that says `workspace:` is not enough on its own: an `overrides` entry in
`pnpm-workspace.yaml` or a `readPackage` hook in `.pnpmfile.cjs` can make pnpm install another
package under that name all the same (#149). So netcheck also reads `pnpm-lock.yaml`, which
records what each dependency resolved to, and which CI installs from with
`--frozen-lockfile`: pnpm refuses that install when the lock does not match the overrides and
hooks in effect. Every importer must resolve a first-party package to a `link:` into that
package's own directory, and every dependency on one must be in the lock. A lock netcheck
cannot read (another `lockfileVersion` than 9.0, or a layout it does not know) leaves no
package first-party. Naming a first-party package in the `overrides` of
`pnpm-workspace.yaml` or in `.pnpmfile.cjs` fails too, as an earlier and clearer message than
the lock's. The root package.json's `pnpm.overrides` and `resolutions` are not read: pnpm 11
ignores both.

What this section says of pnpm was tried with the version CI runs, which the workflow names
(#156): every `pnpm/action-setup` step pins it, the root package.json's `packageManager` has to
name the same one or the action refuses to run, and `pnpm_config_pm_on_fail=error` makes pnpm
stop rather than switch to another version that `devEngines.packageManager` names. A pnpm
update therefore needs the CI role, and goes through "Updating pnpm" below.

The file is the CI role's, so a new dependency of first-party code needs the CI role once.
An entry names a package, not a version: an update of a `network-free` package does not reach
the CI role, and a new version that starts using the network is seen only by the runtime guard
and the `network-isolation` job, and only in code a test runs. Binding entries to versions
would make every dependency update wait for the CI role, so it is not done. The same holds for
a package changed in place: `patchedDependencies` in `pnpm-workspace.yaml` applies a patch to
its files, and `packageExtensions` adds dependencies to its package.json, and neither reaches
the CI role or netcheck. A `network-free` entry is a reader's judgement of one version, not a
scan of the package and everything it depends on; a native module such as
`@matrix-org/matrix-sdk-crypto-nodejs` is seen only by the `network-isolation` job.

## Enforcement

No single check is enough; each covers what the others cannot see (SPECIFICATION.md SEC-1).

| Layer | Catches | Blind to |
| --- | --- | --- |
| `pnpm run netcheck` ([tools/netcheck.ts](../tools/netcheck.ts)) — a static scanner | Network primitives in first-party source, including ambient globals such as `fetch` and `WebSocket` that no import reveals, in the forms listed under [What netcheck reads](#what-netcheck-reads); what no one can read fails whatever the policy says; an npm package the policy does not list | Third-party code beyond what its entry in `packages` records; programs a file starts (below); the forms listed there as unseen; anything else computed at runtime |
| `pnpm run depcruise` ([.dependency-cruiser.cjs](../.dependency-cruiser.cjs), run by [tools/depcruise-check.ts](../tools/depcruise-check.ts)) | The engine, the profile or the port interface depending on a concrete adapter; any package importing one of Node's builtins that is not on netcheck's network-free list, or an npm package netcheck knows to reach the network or `packages` marks `network` (both lists from [`tools/network-modules.json`](../tools/network-modules.json) and `network-policy.json`, which netcheck reads too). It fails, too, when dependency-cruiser finds no TypeScript compiler it supports or leaves a source file of `packages/` or `bridges/` uncruised: without such a compiler dependency-cruiser itself cruises 0 modules and passes | Ambient globals; third-party internals; `bridges/`, `tools/` and `infra/`, which may import network modules under a grant |
| The Vitest runtime guard ([tools/network-guard.ts](../tools/network-guard.ts)) | Any JavaScript connection attempt during a test, **third-party libraries included**: it patches `net.Socket.prototype.connect`, which a global `fetch()` passes through too, and refuses any non-loopback TCP destination. It also refuses a DNS query for a name that is not loopback, through `node:dns` or `node:dns/promises`, and any UDP datagram from `node:dgram`, loopback included, since nothing here sends one. It patches `net.Server.prototype.listen` too, which the servers of `node:http`, `node:https`, `node:tls` and `node:http2` inherit, and refuses a listener that is not on a loopback address: one without a host, which Node binds to every interface, and one on an inherited handle, whose address it cannot read; a Unix socket path stays allowed | Native modules; programs a test starts; code no test exercises |
| A `connect-src` Content Security Policy | Any connection a browser page attempts, at real runtime | Only covers the browser; this repository ships no page, so setting it is the application's part (for example `connect-src 'self' http://127.0.0.1:*`) |
| The CI job `network-isolation` | **Everything, native modules included**: the whole test suite runs as a user whose non-loopback egress the kernel refuses (`iptables -m owner`), after a canary proves the block is in effect | Only what the suite exercises, and only in CI |

**Programs a file starts.** `node:child_process`, `node:worker_threads` and `node:cluster`
are not network primitives to netcheck, though a program a file starts can reach anything.
None of the three destination classes describes what such a program reaches, so a grant
would misstate it. Files that start programs
today: the email bridge runs `gpg`, the Signal bridge runs `signal-cli`, and the test
infrastructure runs `docker`, `gpg` and the bridges. The runtime guard does not see a
child process either, since it patches only the test worker's own Node. What does see one
is the `network-isolation` job: the kernel refuses non-loopback egress to the whole user
the suite runs as, child processes included; a daemon a program hands its work to, such as
Docker's, runs as another user and is not covered. Name matching makes one exception: a
`Worker` (from `worker_threads` or the browser's) counts as a primitive, since the browser's
loads its script from a URL.

The native case is real: `@matrix-org/matrix-sdk-crypto-nodejs` is a Rust binding that
does not go through Node's network stack, so only the kernel-level block would see it
open a socket.

`pnpm run verify:network` runs netcheck, depcruise and the guard's own tests in one go;
run it whenever you touch anything network-related.

### What netcheck reads

netcheck works on the syntax of one file at a time and matches by name: it knows no types
and follows no value from one place to another. Within that, it finds a network primitive
in these forms:

- **Globals** such as `fetch`, `WebSocket` and the browser's loaders (`Image`, `Worker`,
  `importScripts`, …), by their name, as a property or literal key of the global object
  (`globalThis`, `window`, `self`, `global`, their `top`, `parent`, `frames` and `opener`,
  `document.defaultView`, a frame's `contentWindow`, or a variable declared with one of them),
  destructured from it, nested or as a parameter's default, and through `Reflect.get` or a
  property descriptor. `navigator.sendBeacon` likewise, `navigator` held in a variable
  included.
- **Modules** loaded by `import`, `import()`, `require`, `createRequire` under any local name,
  `module.require`, `process.getBuiltinModule`, `import x = require()` or re-exported with
  `export … from`, and a module loaded from an `http:` or `https:` URL. Of Node's builtins
  only those on a list of network-free ones
  ([`tools/network-modules.json`](../tools/network-modules.json)) pass, so one a later Node adds is a finding until
  someone reads it. A module from npm is a finding when `packages` marks it `network`, and
  fails when `packages` does not list it ([above](#the-npm-packages-the-code-imports)); a
  bare name that a later Node knows as a builtin and this one does not fails that way too.

**Unreadable, whatever the policy says,** because no reviewer can tell what they reach: a
computed key on the global object or in a destructuring of it; a module specifier that is
not a literal; `eval` and the `Function` constructor other than in `===`, `!==` or on the
right of `instanceof`; `node:vm`; a `data:` or `blob:` module; `.constructor(…)` called or
built with `new`, except `new this.constructor(…)` in a class's non-static code; a `Worker`
with `eval`; `setTimeout` or `setInterval` with a string; `process.binding`,
`process._linkedBinding`, `process.dlopen` and `Module._load`; and a loader (`require`,
`createRequire`, `getBuiltinModule`) passed on, stored or assigned instead of called.

**Unseen.** What only following a value would show:

- the global object passed to a function or assigned after its declaration
  (`f(window)`, `let g; g = globalThis`), and a key read from it inside that function;
- a `Worker`'s options or a timer's argument held in a variable;
- `.constructor` read without a call and called elsewhere;
- a class's method that a caller runs on another `this` (`C.prototype.m.call(f)`), so that
  its `new this.constructor(…)` builds from that `this`.

These would need a type-aware or data-flow analysis, and a rule that refused every use of the
global object as a value would also refuse the global-object checks bundled libraries make
(`typeof globalThis < "u" ? globalThis : window`). Deliberate evasion of this kind is what the
runtime guard, a page's `connect-src` and the `network-isolation` job are for.

Matching by name has the opposite effect too: a local variable called `window` or `self` is
taken for the global object, so `window[i]` on a local array is refused. Renaming it is the
way out.

### These checks never skip

The tests that need a local Synapse or Greenmail skip cleanly when the server is down —
right for a test that needs infrastructure, wrong for an invariant, because a skipped
invariant check looks exactly like a passing one. So netcheck, depcruise and the guard
run unconditionally in the blocking `ci` job. The CI workflow lists its steps one by one
rather than calling `pnpm run ci`, so a check has to be registered in both places; a
meta-test ([tools/netcheck-wiring.test.ts](../tools/netcheck-wiring.test.ts)) asserts that
the guard is wired into `vitest.config.ts`, that the blocking job runs netcheck, that both
places run depcruise through `tools/depcruise-check.ts` and never bare, and that no
`continue-on-error` has crept onto it.

## Adding a dependency

A new npm package that a scanned file imports needs an entry under `packages`, with the kind
and the reason, in the same pull request; the CI role reviews it. Read what the package
reaches first: its own requires of Node's network modules and the packages it depends on.

## Adding a network connection

1. Ask whether it is needed. A package in Zone A that wants the network is almost always
   a design problem, not a policy one.
2. Put the `network-policy:` annotation at the top of the file, with a sentence on why.
3. Add the entry to `network-policy.json` with the same class and a reason a reviewer can
   check against the code.
4. Run `pnpm run verify:network`.

A pull request that touches `network-policy.json` should get a reviewer's explicit
attention; the file is the whole promise in one place.

## Updating pnpm

The pnpm version CI runs is named twice: by the `version:` of every `pnpm/action-setup` step
in `.github/workflows/ci.yml`, and by the root package.json's `packageManager` (#156). Much of
what this document and the workflow rely on was tried with that version only, so an update is
a pull request the CI role reviews, and it checks the points below again against the new
version, each with a throwaway probe in a scratch workspace whose `packageManager` names it.
The result for pnpm 11.22.0 is in brackets.

1. Change together: `packageManager`, the `version:` of every `pnpm/action-setup` step, and
   each text that names the old version (this document, the comments in `tools/netcheck.ts`,
   docs/versioning.md, "Depending on a release").
2. `pnpm_config_pm_on_fail=error` makes pnpm stop instead of switching to the version that
   `packageManager` or `devEngines.packageManager` names [it does; the variable outranks
   `pmOnFail` in `pnpm-workspace.yaml`, and package.json's `pnpm.pmOnFail` is not read].
   `manage-package-manager-versions=false` is no substitute [it does not stop a switch to the
   version `devEngines.packageManager` names].
3. The switch of `pnpm/action-setup` itself, `pnpm self-update` in its `dest` directory, still
   runs under that variable [it does].
4. Which commands load a hook file [install, rebuild, run and exec, a `globalPnpmfile`
   included], and what keeps them from it [`pnpm_config_ignore_pnpmfile=true` for every
   command, `--ignore-pnpmfile` on install, and `--config.ignore-pnpmfile=true` on rebuild,
   which rejects the flag; `npm_config_ignore_pnpmfile` is not read]. The hook runs before
   `--frozen-lockfile` compares the lock's checksum of it, so the setting, not the lock, keeps
   it from running.
5. What makes a dependency resolve to something other than its spec [`overrides` in
   `pnpm-workspace.yaml` and a `readPackage` hook; the root package.json's `pnpm.overrides`
   and `resolutions` are ignored], and whether `--frozen-lockfile` still refuses a lock that
   does not match them [it does]. A setting the new version reads as well has to be read by
   `collectResolutionSettings` in `tools/netcheck.ts`.
6. The lock's `lockfileVersion` [9.0]. netcheck reads only that one and otherwise leaves no
   package first-party, so a new format fails the check until netcheck reads it.
7. The settings that decide what runs, and where pnpm reads them: `nodeOptions` [reaches run
   and exec], `scriptShell` [reaches install's lifecycle scripts, not rebuild],
   `ignorePnpmfile` [read from `pnpm-workspace.yaml`, not from `.npmrc`]. A file a new setting
   of that kind can be read from has to become the CI role's (CONTRIBUTING.md, "Roles, and how
   a change reaches `main`").
8. On the update's branch, a commit whose `devEngines.packageManager` names another version
   must make every job fail at its first `pnpm install`; the next commit reverts it.
