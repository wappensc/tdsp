import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCryptoMachine, OwnDeviceUnsignedError } from "./crypto-machine.ts";

/**
 * MTX-4's send gate (bindings/matrix.md): the bridge sends into an encrypted room only from a
 * device its account's identity signed. The verdict is the library's
 * (`Device.isCrossSignedByOwner()` of `@matrix-org/matrix-sdk-crypto-nodejs`); these tests put the
 * homeserver's answers, valid and broken, through the bridge's own gate, so that an upgrade that
 * changes the verdict, or a bridge that no longer asks, fails here. And a process that asked for
 * a `Device` has to end cleanly: up to 0.7.0 it aborted. Security tests: only the CI role may
 * change this file (.github/CODEOWNERS); every helper is in it.
 */

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

/** Matrix's canonical JSON: keys sorted, no whitespace, integers only. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("not canonical");
  return JSON.stringify(value);
}

/** An Ed25519 key pair: its public key as Matrix writes it, and a signer of JSON objects. */
function keyPair() {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, randomBytes(32)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = Buffer.from(
    createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32),
  )
    .toString("base64")
    .replace(/=+$/, "");
  const signJson = (value: Record<string, unknown>) => {
    const { signatures: _s, unsigned: _u, ...signed } = value;
    return sign(null, Buffer.from(canonicalJson(signed)), privateKey)
      .toString("base64")
      .replace(/=+$/, "");
  };
  return { publicKey, signJson };
}

type Keys = Record<string, unknown>;
type Pair = ReturnType<typeof keyPair>;

/** `value` with `signer`'s signature under `userId` added. */
function signedBy(value: Keys, userId: string, signer: Pair): Keys {
  const signatures = (value.signatures ?? {}) as Record<string, Record<string, string>>;
  return {
    ...value,
    signatures: {
      ...signatures,
      [userId]: { ...signatures[userId], [`ed25519:${signer.publicKey}`]: signer.signJson(value) },
    },
  };
}

/** A cross-signing key of `userId` with `usage`, signed by `signer` if one is given. */
function crossSigningKey(userId: string, usage: string, own: Pair, signer?: Pair): Keys {
  const key = {
    user_id: userId,
    usage: [usage],
    keys: { [`ed25519:${own.publicKey}`]: own.publicKey },
  };
  return signer === undefined ? key : signedBy(key, userId, signer);
}

type Answer = Record<string, Record<string, Keys>>;

const USER = "@alice:example.org";
const DEVICE = "TDSPGATE";
const ROOM = "!room:example.org";

/** The account's three cross-signing keys, and the homeserver's answer built from them. */
function identity() {
  const [master, ssk, usk] = [keyPair(), keyPair(), keyPair()];
  const answer = (device: Keys): Answer => ({
    device_keys: { [USER]: { [DEVICE]: device } as Keys },
    master_keys: { [USER]: crossSigningKey(USER, "master", master) },
    self_signing_keys: { [USER]: crossSigningKey(USER, "self_signing", ssk, master) },
    user_signing_keys: { [USER]: crossSigningKey(USER, "user_signing", usk, master) },
  });
  return { master, ssk, usk, answer };
}
type Identity = ReturnType<typeof identity>;

/** A second, valid Ed25519 key, as a member of `keys`. */
function anotherKey(): Record<string, string> {
  const { publicKey } = keyPair();
  return { [`ed25519:${publicKey}`]: publicKey };
}

/** A cross-signing key with `second` beside its own key, signed by `signer` if one is given. */
function withSecondKey(
  userId: string,
  usage: string,
  own: Pair,
  signer?: Pair,
  second: Record<string, string> = anotherKey(),
): Keys {
  const key = crossSigningKey(userId, usage, own);
  const two = { ...key, keys: { ...(key.keys as Keys), ...second } };
  return signer === undefined ? two : signedBy(two, userId, signer);
}

/**
 * The bridge's crypto machine against a homeserver that lists its own device as `answer` says,
 * given the keys the device uploaded. `answer` can be replaced while it runs. With `before`, the
 * bridge started again on the store of an earlier one, which has uploaded its keys already.
 */
async function bridge(
  answer: (deviceKeys: Keys) => unknown,
  before?: { readonly store: string; readonly deviceKeys: () => Keys | undefined },
) {
  const server = { answer };
  let deviceKeys = before?.deviceKeys();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    if (url.endsWith("/account/whoami")) return Response.json({ user_id: USER, device_id: DEVICE });
    if (url.endsWith("/keys/upload")) {
      deviceKeys ??= body?.device_keys;
      return Response.json({ one_time_key_counts: { signed_curve25519: 50 } });
    }
    if (url.endsWith("/keys/query"))
      return Response.json(
        deviceKeys === undefined ? { device_keys: {} } : server.answer(deviceKeys),
      );
    if (url.endsWith("/keys/claim")) return Response.json({ one_time_keys: {}, failures: {} });
    if (url.includes("/sendToDevice/")) return Response.json({});
    return new Response("unexpected", { status: 500 });
  });
  const store = before?.store ?? mkdtempSync(join(tmpdir(), "own-device-gate-"));
  const crypto = await createCryptoMachine(
    { homeserverUrl: "http://homeserver.test", accessToken: "t" },
    store,
  );
  return {
    server,
    crypto,
    store,
    deviceKeys: () => deviceKeys,
    send: () => crypto.ensureRoomKeyShared(ROOM, [USER]),
    end: () => {
      crypto.close();
      rmSync(store, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Each: what the homeserver answers for the account `id` whose device keys are `device`. Not here:
 * keys that name another device and are signed by this one, which only the machine itself could sign.
 */
const BROKEN: ReadonlyArray<readonly [string, (id: Identity, device: Keys) => unknown]> = [
  [
    "the self-signing key signed by another key, not the master key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: { [USER]: crossSigningKey(USER, "self_signing", id.ssk, keyPair()) },
    }),
  ],
  [
    "no user-signing key",
    (id, device) => ({ ...id.answer(signedBy(device, USER, id.ssk)), user_signing_keys: {} }),
  ],
  [
    "the self-signing key with the usage of a user-signing key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: { [USER]: crossSigningKey(USER, "user_signing", id.ssk, id.master) },
    }),
  ],
  [
    "a member added to the device's keys after both signed them",
    (id, device) => id.answer({ ...signedBy(device, USER, id.ssk), "org.example.added": "after" }),
  ],
  [
    "a master key with a second key (RUSTSEC-2026-0699)",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      master_keys: { [USER]: withSecondKey(USER, "master", id.master) },
    }),
  ],
  [
    "a self-signing key with a second key, signed by the master key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: { [USER]: withSecondKey(USER, "self_signing", id.ssk, id.master) },
    }),
  ],
  [
    "the user-signing key not signed by the master key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      user_signing_keys: { [USER]: crossSigningKey(USER, "user_signing", id.usk, keyPair()) },
    }),
  ],
  [
    "the self-signing key with a second usage",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: {
        [USER]: signedBy(
          {
            ...crossSigningKey(USER, "self_signing", id.ssk),
            usage: ["self_signing", "user_signing"],
          },
          USER,
          id.master,
        ),
      },
    }),
  ],
  [
    "the device's keys without the device's own signature",
    (id, { signatures: _own, ...device }) => id.answer(signedBy(device, USER, id.ssk)),
  ],
  [
    "the device's keys publishing another key, signed by it",
    (id, { signatures: _own, ...device }) => {
      const foreign = keyPair();
      const published = {
        ...device,
        keys: { ...(device.keys as Keys), [`ed25519:${DEVICE}`]: foreign.publicKey },
      };
      const signatures = { [USER]: { [`ed25519:${DEVICE}`]: foreign.signJson(published) } };
      return id.answer(signedBy({ ...published, signatures }, USER, id.ssk));
    },
  ],
  [
    "a self-signing key of another user, signed by the master key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: {
        [USER]: signedBy(
          crossSigningKey("@bob:example.org", "self_signing", id.ssk),
          USER,
          id.master,
        ),
      },
    }),
  ],
  [
    "a self-signing key with a second Ed25519 key that is no key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      self_signing_keys: {
        [USER]: withSecondKey(USER, "self_signing", id.ssk, id.master, {
          "ed25519:~bad": "bm90IGEga2V5",
        }),
      },
    }),
  ],
  [
    "a user-signing key with a second key, signed by the master key",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      user_signing_keys: { [USER]: withSecondKey(USER, "user_signing", id.usk, id.master) },
    }),
  ],
  [
    "a master key with a second key of another kind",
    (id, device) => ({
      ...id.answer(signedBy(device, USER, id.ssk)),
      master_keys: {
        [USER]: withSecondKey(USER, "master", id.master, undefined, {
          "org.example.kind:1": "abc",
        }),
      },
    }),
  ],
  [
    "no cross-signing keys",
    (id, device) => ({ device_keys: id.answer(signedBy(device, USER, id.ssk)).device_keys }),
  ],
  ["neither devices nor keys of the account", () => ({ device_keys: { [USER]: {} } })],
];

/** The device is listed, and its signature by the account's identity is missing or is another's. */
const UNSIGNED: ReadonlyArray<readonly [string, (id: Identity, device: Keys) => unknown]> = [
  ["the device not signed by the self-signing key", (id, device) => id.answer(device)],
  [
    "the device signed by another key under the self-signing key's id",
    (id, device) => {
      const own = (device.signatures as Record<string, Keys>)[USER];
      const forged = { [`ed25519:${id.ssk.publicKey}`]: keyPair().signJson(device) };
      return id.answer({ ...device, signatures: { [USER]: { ...own, ...forged } } });
    },
  ],
  [
    "a new identity of the account that did not sign the device",
    (id, device) => identity().answer(signedBy(device, USER, id.ssk)),
  ],
];

describe("the bridge sends only from a device its account's identity signed (MTX-4)", () => {
  it("sends when the homeserver's answer holds a valid chain", async () => {
    const id = identity();
    const own = await bridge((device) => id.answer(signedBy(device, USER, id.ssk)));
    try {
      await own.send();
    } finally {
      own.end();
    }
  });

  it.each([...UNSIGNED, ...BROKEN])("does not send for %s", async (_name, answer) => {
    const id = identity();
    const own = await bridge((device) => answer(id, device));
    try {
      await expect(own.send()).rejects.toBeInstanceOf(OwnDeviceUnsignedError);
    } finally {
      own.end();
    }
  });
});

describe("the bridge judges by what the homeserver answers now, not by its store alone (MTX-4)", () => {
  it("sends once the homeserver lists the device as signed, with no /sync in between", async () => {
    const id = identity();
    const own = await bridge((device) => id.answer(device));
    try {
      await expect(own.send()).rejects.toBeInstanceOf(OwnDeviceUnsignedError);
      own.server.answer = (device) => id.answer(signedBy(device, USER, id.ssk));
      await own.send();
    } finally {
      own.end();
    }
  });

  it("does not send after a restart on the same store when the homeserver lists the device unsigned", async () => {
    const id = identity();
    const first = await bridge((device) => id.answer(signedBy(device, USER, id.ssk)));
    try {
      await first.send(); // signed, and stored as signed
    } catch (error) {
      first.end();
      throw error;
    }
    first.crypto.close();
    const again = await bridge((device) => id.answer(device), first);
    try {
      expect(again.deviceKeys()).toBeDefined();
      await expect(again.send()).rejects.toBeInstanceOf(OwnDeviceUnsignedError);
    } finally {
      again.end();
    }
  });
});

describe("a change of the account's own devices makes the next send ask again (MTX-4)", () => {
  it.each(UNSIGNED)(
    "refuses to send once a /sync lists the own devices as changed: %s",
    async (_name, answer) => {
      const id = identity();
      const own = await bridge((device) => id.answer(signedBy(device, USER, id.ssk)));
      try {
        await own.send(); // signed: it sends

        own.server.answer = (device) => answer(id, device); // it changes at the homeserver
        await own.crypto.receiveSync([], ["@bob:example.org"], [], {}); // another account's devices
        await own.send(); // no change of the own devices reported: the verdict stands

        await own.crypto.receiveSync([], [USER], [], {}); // the own devices changed
        await expect(own.send()).rejects.toBeInstanceOf(OwnDeviceUnsignedError);
      } finally {
        own.end();
      }
    },
  );

  it.each(BROKEN)(
    "keeps a verified signature through an answer that verifies nothing: %s",
    async (_name, answer) => {
      const id = identity();
      const own = await bridge((device) => id.answer(signedBy(device, USER, id.ssk)));
      try {
        await own.send();
        own.server.answer = (device) => answer(id, device);
        await own.crypto.receiveSync([], [USER], [], {});
        await own.send();
      } finally {
        own.end();
      }
    },
  );
});

/**
 * Run in a process of its own with the library's path: asks for the own `Device`, closes the
 * machine while that `Device` is alive, and ends.
 */
const ASKS_AND_ENDS = `
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { OlmMachine, UserId, DeviceId } = createRequire(import.meta.url)(process.argv[2]);
const [user, device] = ["@alice:example.org", "TDSPEND"];
const store = mkdtempSync(join(tmpdir(), "own-device-end-"));
const machine = await OlmMachine.initialize(new UserId(user), new DeviceId(device), store, "p", 0);
globalThis.held = await machine.getDevice(new UserId(user), new DeviceId(device));
machine.close();
rmSync(store, { recursive: true, force: true });
process.stdout.write(held === null ? "no device" : "asked");
`;

describe("a process that asked for its own device ends cleanly (MTX-4)", () => {
  it("does not abort when a Device outlives its machine's close()", () => {
    const dir = mkdtempSync(join(tmpdir(), "own-device-end-"));
    try {
      const script = join(dir, "asks-and-ends.mjs");
      writeFileSync(script, ASKS_AND_ENDS);
      const library = createRequire(import.meta.url).resolve(
        "@matrix-org/matrix-sdk-crypto-nodejs",
      );
      const run = spawnSync(process.execPath, [script, library], {
        encoding: "utf8",
        timeout: 60_000,
      });
      expect({ stdout: run.stdout, status: run.status, signal: run.signal }, run.stderr).toEqual({
        stdout: "asked",
        status: 0,
        signal: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
