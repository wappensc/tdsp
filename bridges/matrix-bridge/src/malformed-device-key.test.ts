import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceId, OlmMachine, UserId } from "@matrix-org/matrix-sdk-crypto-nodejs";
import { afterEach, describe, expect, it } from "vitest";

/**
 * A member's device keys reach the bridge in the homeserver's `/keys/query` response, as the
 * member uploaded them; a local Synapse accepts and serves an Ed25519 key of 44 characters
 * without padding. Such a key decodes to 33 bytes, and vodozemac before 0.11.2 panicked on it,
 * so `markRequestAsSent` rejected and every key share for a room with that member failed
 * (`ensureRoomKeyShared` in crypto-machine.ts). The device has to be left out instead, and the
 * machine has to go on taking the others.
 */
describe("a member's device key the library cannot decode", () => {
  const dirs: string[] = [];
  const machines: OlmMachine[] = [];

  afterEach(() => {
    for (const machine of machines.splice(0)) {
      machine.close();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function machineOf(userId: string, deviceId: string): Promise<OlmMachine> {
    const dir = mkdtempSync(join(tmpdir(), "malformed-device-key-"));
    dirs.push(dir);
    const machine = await OlmMachine.initialize(
      new UserId(userId),
      new DeviceId(deviceId),
      dir,
      "test",
      0,
    );
    machines.push(machine);
    return machine;
  }

  /** `user`'s `device`, with `ed25519` as its Ed25519 key, as `/keys/query` returns it. */
  function deviceKeys(user: string, device: string, ed25519: string) {
    return {
      user_id: user,
      device_id: device,
      algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
      keys: { [`curve25519:${device}`]: "A".repeat(43), [`ed25519:${device}`]: ed25519 },
      signatures: { [user]: { [`ed25519:${device}`]: "A".repeat(86) } },
    };
  }

  it("is left out of a keys/query response without failing it", async () => {
    const machine = await machineOf("@alice:localhost", "ALICE");
    const bob = new UserId("@bob:localhost");
    await machine.updateTrackedUsers([bob]);
    const query = machine.queryKeysForUsers([bob]);
    const response = {
      device_keys: {
        "@bob:localhost": { BOB: deviceKeys("@bob:localhost", "BOB", "A".repeat(44)) },
      },
      master_keys: {
        "@bob:localhost": {
          user_id: "@bob:localhost",
          usage: ["master"],
          keys: { [`ed25519:${"A".repeat(44)}`]: "A".repeat(44) },
        },
      },
      failures: {},
    };

    await machine.markRequestAsSent(query.id, query.type, JSON.stringify(response));
    expect(await machine.getDevice(bob, new DeviceId("BOB"))).toBeNull();
  });

  it("leaves the machine able to take the next response", async () => {
    const alice = await machineOf("@alice:localhost", "ALICE");
    const carol = await machineOf("@carol:localhost", "CAROL");
    const bob = new UserId("@bob:localhost");
    const carolId = new UserId("@carol:localhost");
    await alice.updateTrackedUsers([bob]);
    const first = alice.queryKeysForUsers([bob]);
    await alice.markRequestAsSent(
      first.id,
      first.type,
      JSON.stringify({
        device_keys: {
          "@bob:localhost": { BOB: deviceKeys("@bob:localhost", "BOB", "A".repeat(44)) },
        },
        failures: {},
      }),
    );

    // Carol's real device keys, signed by her own machine, are taken after bob's broken ones.
    const upload = (await carol.outgoingRequests())[0];
    const carolKeys = JSON.parse(upload?.body ?? "{}").device_keys;
    expect(carolKeys?.device_id).toBe("CAROL");
    await alice.updateTrackedUsers([carolId]);
    const second = alice.queryKeysForUsers([carolId]);
    await alice.markRequestAsSent(
      second.id,
      second.type,
      JSON.stringify({ device_keys: { "@carol:localhost": { CAROL: carolKeys } }, failures: {} }),
    );
    expect(await alice.getDevice(carolId, new DeviceId("CAROL"))).not.toBeNull();
  });
});
