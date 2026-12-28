import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceId,
  DeviceLists,
  EncryptionSettings,
  KeysUploadRequest,
  OlmMachine,
  RoomId,
  UserId,
} from "@matrix-org/matrix-sdk-crypto-nodejs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCryptoMachine } from "./crypto-machine.ts";

/**
 * serde_json, the crypto library's JSON parser, reserves one object member for itself and, from
 * the version in `@matrix-org/matrix-sdk-crypto-nodejs` 0.8.0 on, refuses a whole text that has it
 * in a nested value. Any Matrix user can send the bridge's device a to-device event with it, and
 * have it in their device keys. Neither may cost the bridge the room keys of the same /sync round
 * (TRN-7: the round's position has moved on) or the other devices of the same key query.
 * Security tests: only the CI role may change this file (.github/CODEOWNERS); every helper is in it.
 */

const RESERVED = { "$serde_json::private::RawValue": 1 };
const ALICE = "@alice:example.org";
const BOB = "@bob:example.org";
const ROOM = "!room:example.org";

type Json = Record<string, unknown>;

describe("the JSON member the crypto library's parser reserves", () => {
  const cleanUps: Array<() => void> = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const cleanUp of cleanUps.splice(0).reverse()) {
      cleanUp();
    }
  });

  function storeDirectory(): string {
    const dir = mkdtempSync(join(tmpdir(), "reserved-json-member-"));
    cleanUps.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  /**
   * The bridge's machine (alice), and what bob's device sends it in an encrypted room: the
   * to-device event with the room key, and a room event under that key. `bobsDevices` is what the
   * homeserver answers when alice asks for bob's devices.
   */
  async function aliceAndBob(bobsDevices: (bobKeys: Json) => Json) {
    const bob = await OlmMachine.initialize(
      new UserId(BOB),
      new DeviceId("BOB"),
      storeDirectory(),
      "test",
      0,
    );
    cleanUps.push(() => bob.close());
    const bobUpload = (await bob.outgoingRequests()).find((r) => r instanceof KeysUploadRequest);
    const bobKeys = JSON.parse(bobUpload?.body ?? "{}").device_keys as Json;

    let aliceUpload: { device_keys: Json; one_time_keys: Json } | undefined;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/account/whoami")) {
        return Response.json({ user_id: ALICE, device_id: "ALICE" });
      }
      if (url.endsWith("/keys/upload")) {
        aliceUpload ??= JSON.parse(String(init?.body));
        return Response.json({ one_time_key_counts: { signed_curve25519: 50 } });
      }
      if (url.endsWith("/keys/query")) {
        const asked = Object.keys(JSON.parse(String(init?.body)).device_keys);
        return Response.json({
          device_keys: {
            ...(asked.includes(ALICE) ? { [ALICE]: { ALICE: aliceUpload?.device_keys } } : {}),
            ...(asked.includes(BOB) ? { [BOB]: bobsDevices(bobKeys) } : {}),
          },
          failures: {},
        });
      }
      return new Response("unexpected", { status: 500 });
    });
    const alice = await createCryptoMachine(
      { homeserverUrl: "http://homeserver.test", accessToken: "t" },
      storeDirectory(),
    );
    cleanUps.push(() => alice.close());
    if (aliceUpload === undefined) {
      throw new Error("alice's machine uploaded no keys");
    }

    const aliceId = new UserId(ALICE);
    await bob.updateTrackedUsers([aliceId]);
    const query = bob.queryKeysForUsers([aliceId]);
    await bob.markRequestAsSent(
      query.id,
      query.type,
      JSON.stringify({
        device_keys: { [ALICE]: { ALICE: aliceUpload.device_keys } },
        failures: {},
      }),
    );
    const claim = await bob.getMissingSessions([aliceId]);
    const oneTimeKey = Object.entries(aliceUpload.one_time_keys)[0];
    if (claim === null || oneTimeKey === undefined) {
      throw new Error("bob's machine cannot open a session with alice's");
    }
    await bob.markRequestAsSent(
      claim.id,
      claim.type,
      JSON.stringify({
        one_time_keys: { [ALICE]: { ALICE: Object.fromEntries([oneTimeKey]) } },
        failures: {},
      }),
    );
    const room = new RoomId(ROOM);
    const [share] = await bob.shareRoomKey(room, [aliceId], new EncryptionSettings());
    const roomKey = {
      type: "m.room.encrypted",
      sender: BOB,
      content: JSON.parse(share?.body ?? "{}").messages[ALICE].ALICE as unknown,
    };
    const frame = {
      type: "m.room.encrypted",
      event_id: "$frame",
      sender: BOB,
      room_id: ROOM,
      origin_server_ts: 1,
      content: JSON.parse(await bob.encryptRoomEvent(room, "org.example.frame", "{}")) as unknown,
    };
    return { alice, roomKey, frame };
  }

  /**
   * What the bridge answers for bob's frame once it has the room key and knows bob's device: that
   * its owner has not signed it (MTX-4). Without the key, or without bob's devices, it is not this.
   */
  const KEY_AND_DEVICE_KNOWN = {
    ok: false,
    unsignedSender: true,
    reason: "Encrypted by a device not verified by its owner.",
  };

  it("in one to-device event does not cost the room key of the same round", async () => {
    const { alice, roomKey, frame } = await aliceAndBob((bobKeys) => ({ BOB: bobKeys }));
    const stranger = {
      type: "org.example.any",
      sender: "@mallory:example.org",
      content: { a: RESERVED },
    };
    await alice.receiveSync([stranger, roomKey], [], [], { signed_curve25519: 50 });
    expect(await alice.decryptRoomEvent(frame, ROOM)).toEqual(KEY_AND_DEVICE_KNOWN);
  });

  it("in one device's keys does not cost the other devices of the same query", async () => {
    const { alice, roomKey, frame } = await aliceAndBob((bobKeys) => ({
      BOB: bobKeys,
      OTHER: { ...bobKeys, device_id: "OTHER", "org.example.any": RESERVED },
    }));
    await alice.receiveSync([roomKey], [], [], { signed_curve25519: 50 });
    expect(await alice.decryptRoomEvent(frame, ROOM)).toEqual(KEY_AND_DEVICE_KNOWN);
  });

  it("is what the library refuses, so this module still has a reason to take it out", async () => {
    const machine = await OlmMachine.initialize(
      new UserId(ALICE),
      new DeviceId("PLAIN"),
      storeDirectory(),
      "test",
      0,
    );
    cleanUps.push(() => machine.close());
    const event = { type: "org.example.any", sender: BOB, content: { a: RESERVED } };
    await expect(
      machine.receiveSyncChanges(JSON.stringify([event]), new DeviceLists([], []), {}, []),
    ).rejects.toThrow("RawValue");
  });
});
