import {
  DeviceId,
  DeviceLists,
  EncryptionSettings,
  KeysClaimRequest,
  KeysQueryRequest,
  KeysUploadRequest,
  OlmMachine,
  RoomId,
  ToDeviceRequest,
  UserId,
} from "@matrix-org/matrix-sdk-crypto-nodejs";
import {
  claimKeys,
  type MatrixApiConfig,
  queryKeys,
  sendToDevice,
  uploadKeys,
  whoami,
} from "./matrix-api.ts";

/**
 * `ShieldColor.None` of `@matrix-org/matrix-sdk-crypto-nodejs`, whose `.d.ts` declares it as an
 * ambient `const enum`, which this project's `isolatedModules` cannot read (see
 * `processOutgoingRequests`).
 */
const SHIELD_COLOR_NONE = 2;

/**
 * An object member serde_json, the library's JSON parser, reserves for itself. Any Matrix user can
 * send this device a to-device event that has it, and any user can have it in their device keys;
 * a local Synapse passes both on. The library then refuses the whole text it is in
 * ("unsupported nesting of RawValue"): the other to-device events of the /sync round, room keys
 * among them, or every other device of a key query.
 */
const RESERVED_JSON_MEMBER = "$serde_json::private::RawValue";

/**
 * `text`, JSON from the homeserver, as the library can read it: without that member, wherever it
 * is. Device keys that had it no longer match their signature, so the library leaves that device
 * out. A text without it is passed on as it is.
 */
function readableByLibrary(text: string): string {
  let found = false;
  const value: unknown = JSON.parse(text, (key, member: unknown) => {
    if (key === RESERVED_JSON_MEMBER) {
      found = true;
      return undefined;
    }
    return member;
  });
  return found ? JSON.stringify(value) : text;
}

/**
 * This bridge's own device is not signed by its account's identity, so it may not send into an
 * encrypted room (MTX-4): Matrix clients share no room keys with it, and members would refuse
 * what it sends. Only a person lifts it, by confirming the device with the account's recovery
 * key (`pnpm run matrix:confirm-device`); a send fails as `needs-person`.
 */
export class OwnDeviceUnsignedError extends Error {
  constructor(deviceId: string) {
    super(
      `this bridge's device ${deviceId} is not signed by its account's identity: confirm it with the recovery key (pnpm run matrix:confirm-device)`,
    );
    this.name = "OwnDeviceUnsignedError";
  }
}

/**
 * Wraps `@matrix-org/matrix-sdk-crypto-nodejs`'s `OlmMachine` — the
 * native (N-API, not WASM) sibling package to the one `matrix-js-sdk`
 * depends on internally, chosen over it specifically because it alone
 * offers real Node persistence: `matrix-js-sdk`'s own bundled WASM crypto
 * has no working Node store at all. `OlmMachine` is a sans-IO state machine: every method here that
 * changes its state can produce `outgoingRequests()` the caller must
 * actually send and feed back via `markRequestAsSent()` — `matrix-api.ts`'s
 * plain `fetch()` calls are the transport, verified against a real Synapse
 * and two real accounts.
 *
 * **Verified, not assumed from the type declarations**: a
 * `shareRoomKey()` call fails silently (produces to-device requests that
 * the *receiver* cannot actually decrypt) unless `getMissingSessions()`
 * has first been used to establish a 1:1 Olm session with the target
 * device — the library's own types do not make this ordering requirement
 * obvious; without it a real encrypt/decrypt round trip fails with "Can't
 * find the room key to decrypt the event".
 */
export interface CryptoMachine {
  readonly userId: string;
  readonly deviceId: string;
  /**
   * Ensures the given room's current Megolm outbound session (creating
   * one if needed) has been shared with every one of `memberUserIds`'
   * devices — call this before every {@link encryptRoomEvent}, not just
   * once, since a newly-bound room or a member who joined since the
   * last share otherwise never receives the key (this is *why* a
   * message sent before a member joins stays permanently undecryptable
   * to them — the Megolm history caveat (bindings/matrix.md §13.3), tested live in
   * `crypto.security.test.ts`, and unrelated to Matrix's own transport history:
   * even with full transport history, no Megolm key was ever shared
   * with a device that didn't exist as a share target yet).
   */
  ensureRoomKeyShared(roomId: string, memberUserIds: readonly string[]): Promise<void>;
  /** `content` is the *inner*, still-TDSP-specific event content (the same shape a plaintext send would use) — this returns the `m.room.encrypted` event's own content, ready to `PUT` as `m.room.encrypted`. */
  encryptRoomEvent(roomId: string, innerEventType: string, content: unknown): Promise<unknown>;
  /** `rawEvent` is the full `m.room.encrypted` timeline event as received via `/sync`. Returns the decrypted inner event's `content`/`type`/`sender` on success, or a reason string (never throws) on failure — the "no key" case (the Megolm history caveat) is an expected, not exceptional, outcome. */
  decryptRoomEvent(
    rawEvent: unknown,
    roomId: string,
  ): Promise<
    | { ok: true; content: unknown; type: string; sender: string }
    | { ok: false; reason: string; readonly unsignedSender?: true }
  >;
  /** Feeds one `/sync` round's to-device events and device-list changes into the machine — must be called every poll, even when both are empty, so the machine's own missing-one-time-key bookkeeping (`oneTimeKeyCounts`) stays current. */
  receiveSync(
    toDeviceEvents: readonly unknown[],
    deviceListsChanged: readonly string[],
    deviceListsLeft: readonly string[],
    oneTimeKeyCounts: Readonly<Record<string, number>>,
  ): Promise<void>;
  /** Must be called before the process exits — the native binding aborts with `SIGABRT` otherwise. */
  close(): void;
}

/** The machine `createCryptoMachine` makes: also names this device's public Ed25519 identity key. */
export interface LiveCryptoMachine extends CryptoMachine {
  /** Unpadded Base64; public, what `GET /device` reports (docs/matrix-device-confirmation.md). */
  readonly ed25519: string;
}

async function processOutgoingRequests(
  machine: OlmMachine,
  config: MatrixApiConfig,
): Promise<void> {
  // Looped, not a single pass: marking one request as sent can make the
  // machine produce further requests (e.g. a keys/query response
  // revealing devices that then need a keys/claim); a real exchange needs
  // more than one round to converge.
  for (let round = 0; round < 10; round++) {
    const requests = await machine.outgoingRequests();
    if (requests.length === 0) {
      return;
    }
    for (const request of requests) {
      // `instanceof`, not a switch on `request.type`: the package's own
      // `.d.ts` declares `RequestType` as an *ambient* `const enum`
      // (no member access allowed under this project's `isolatedModules`/
      // `verbatimModuleSyntax`). Each request class is a real, importable value though,
      // so narrowing on the class works exactly as well.
      let response: string;
      if (request instanceof KeysUploadRequest) {
        response = await uploadKeys(config, request.body);
      } else if (request instanceof KeysQueryRequest) {
        response = await queryKeys(config, request.body);
      } else if (request instanceof KeysClaimRequest) {
        response = await claimKeys(config, request.body);
      } else if (request instanceof ToDeviceRequest) {
        response = await sendToDevice(config, request.eventType, request.txnId, request.body);
      } else {
        // SignatureUpload/RoomMessage/KeysBackup: not produced by any
        // operation this module performs (no cross-signing, no
        // `send_message` helper, no key backup) — if one ever appears,
        // that is a real gap, not something to silently half-handle.
        throw new Error(`unhandled OlmMachine outgoing request: ${request.constructor.name}`);
      }
      await machine.markRequestAsSent(request.id, request.type, readableByLibrary(response));
    }
  }
  throw new Error("processOutgoingRequests did not converge after 10 rounds");
}

export async function createCryptoMachine(
  config: MatrixApiConfig,
  storePath: string,
): Promise<LiveCryptoMachine> {
  const { userId, deviceId } = await whoami(config);
  const machine = await OlmMachine.initialize(
    new UserId(userId),
    new DeviceId(deviceId),
    storePath,
    // A fixed, non-secret passphrase: this store lives under the
    // already-gitignored credentials/ tree, protected
    // by filesystem permissions the same way the rest of that tree is —
    // not by this passphrase, which exists because the library requires
    // one, not as an independent secret worth managing separately.
    "tdsp-matrix-bridge",
    0, // StoreType.Sqlite
  );

  const ed25519 = machine.identityKeys.ed25519.toBase64();

  // Upload this device's own keys immediately — every later
  // shareRoomKey/encrypt call assumes it's already done.
  await processOutgoingRequests(machine, config);

  // A `/sync` reports a device-list change only after its `since` position, and the bridge's
  // first `/sync` has none. A device that uploaded its keys between this machine's key query and
  // that first `/sync` would never be reported, and never get a room key (MTX-4). So, after the
  // first `/sync`, each user a key is shared with is queried once more, outside the machine's own
  // tracking; every later change comes in a `/sync`'s `device_lists`.
  let firstSyncDone = false;
  const queriedAfterFirstSync = new Set<string>();
  // Senders whose devices were queried again because a frame of theirs showed a shield (MTX-4).
  const queriedForTrust = new Set<string>();

  /** Queries `users`' devices now, outside the machine's own tracking, and tracks them from then on. */
  async function queryDevicesOf(users: readonly string[]): Promise<void> {
    const ids = users.map((id) => new UserId(id));
    await machine.updateTrackedUsers(ids);
    const query = machine.queryKeysForUsers(ids);
    const response = await queryKeys(config, query.body);
    await machine.markRequestAsSent(query.id, query.type, readableByLibrary(response));
  }

  /**
   * Whether this device is signed by its account's identity (MTX-4), as the library's
   * `Device.isCrossSignedByOwner()` answers after a fresh query. The library stores only keys
   * that verify: an answer whose keys do not, or that leaves them out, changes
   * nothing, and a device signed before stays signed; an answer in which the device lacks the
   * signature, or a new identity that did not sign it, ends that. Once signed, it is asked again
   * only after a /sync reports a change of the account's own devices; until then, at every send,
   * so a device a person has just confirmed sends at once.
   */
  let ownSignedSinceLastChange = false;
  async function ownDeviceSigned(): Promise<boolean> {
    if (ownSignedSinceLastChange) {
      return true;
    }
    await queryDevicesOf([userId]);
    const device = await machine.getDevice(new UserId(userId), new DeviceId(deviceId));
    ownSignedSinceLastChange = device?.isCrossSignedByOwner() === true;
    return ownSignedSinceLastChange;
  }

  return {
    userId,
    deviceId,
    ed25519,

    async ensureRoomKeyShared(roomId, memberUserIds) {
      const memberIds = memberUserIds.map((id) => new UserId(id));
      await machine.updateTrackedUsers(memberIds);
      await processOutgoingRequests(machine, config);

      const unqueried = firstSyncDone
        ? [...new Set(memberUserIds)].filter((id) => !queriedAfterFirstSync.has(id))
        : [];
      if (unqueried.length > 0) {
        const query = machine.queryKeysForUsers(unqueried.map((id) => new UserId(id)));
        const response = await queryKeys(config, query.body);
        await machine.markRequestAsSent(query.id, query.type, readableByLibrary(response));
        for (const id of unqueried) {
          queriedAfterFirstSync.add(id);
        }
      }

      // The own device is what members' clients share keys with and take frames from only once
      // its owner signed it (MTX-4); its signature comes with the account's devices, queried above.
      if (!(await ownDeviceSigned())) {
        throw new OwnDeviceUnsignedError(deviceId);
      }

      const missingSessions = await machine.getMissingSessions(memberIds);
      if (missingSessions) {
        const response = await claimKeys(config, missingSessions.body);
        await machine.markRequestAsSent(
          missingSessions.id,
          missingSessions.type,
          readableByLibrary(response),
        );
      }

      // To every device of every member, not only those their owners signed as MTX-4 asks: the
      // library shares by identity (`CollectStrategy.IdentityBasedStrategy`) only while it trusts
      // the account's own identity, which in this version it does only holding the account's
      // private master key, and this bridge does not keep it (docs/matrix-device-confirmation.md).
      // A known gap (CONFORMANCE.md): a device a homeserver added gets the room key.
      const shareRequests = await machine.shareRoomKey(
        new RoomId(roomId),
        memberIds,
        new EncryptionSettings(),
      );
      for (const request of shareRequests) {
        const response = await sendToDevice(config, request.eventType, request.txnId, request.body);
        await machine.markRequestAsSent(request.id, request.type, response);
      }
      await processOutgoingRequests(machine, config);
    },

    async encryptRoomEvent(roomId, innerEventType, content) {
      const encrypted = await machine.encryptRoomEvent(
        new RoomId(roomId),
        innerEventType,
        JSON.stringify(content),
      );
      return JSON.parse(encrypted);
    },

    async decryptRoomEvent(rawEvent, roomId) {
      try {
        const decrypt = () =>
          machine.decryptRoomEvent(JSON.stringify(rawEvent), new RoomId(roomId));
        let decrypted = await decrypt();
        // A frame is taken only from a device its owner signed (MTX-4): a homeserver can add a
        // device to any account and would otherwise write as any member. The library's lenient
        // shield shows no shield for exactly those devices, as tried against Synapse; a session
        // from before the bridge collected trust information is refused too.
        let shield = decrypted.shieldState(false);
        const sender = decrypted.sender?.toString();
        if (
          (shield === null || shield.color !== SHIELD_COLOR_NONE) &&
          sender !== undefined &&
          !queriedForTrust.has(sender)
        ) {
          // A bridge that has not sent to the room yet has never asked for the sender's devices,
          // and a sender it never asked about shows the shield of an unsigned device: asked once,
          // the shield is the device's own.
          queriedForTrust.add(sender);
          await queryDevicesOf([sender]);
          decrypted = await decrypt();
          shield = decrypted.shieldState(false);
        }
        if (shield === null || shield.color !== SHIELD_COLOR_NONE) {
          return {
            ok: false,
            reason: shield?.message ?? "the sending device's authenticity is unknown",
            unsignedSender: true,
          };
        }
        const parsed = JSON.parse(decrypted.event) as { content: unknown; type: string };
        return {
          ok: true,
          content: parsed.content,
          type: parsed.type,
          sender: decrypted.sender?.toString() ?? "",
        };
      } catch (error) {
        // Expected, not exceptional: the Megolm history caveat
        // ("a newly joined member cannot decrypt messages sent before
        // they joined") surfaces exactly here — see crypto.security.test.ts.
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },

    async receiveSync(toDeviceEvents, deviceListsChanged, deviceListsLeft, oneTimeKeyCounts) {
      if (deviceListsChanged.includes(userId)) {
        ownSignedSinceLastChange = false;
      }
      await machine.receiveSyncChanges(
        readableByLibrary(JSON.stringify(toDeviceEvents)),
        new DeviceLists(
          deviceListsChanged.map((id) => new UserId(id)),
          deviceListsLeft.map((id) => new UserId(id)),
        ),
        oneTimeKeyCounts,
        [],
      );
      await processOutgoingRequests(machine, config);
      firstSyncDone = true;
    },

    close() {
      machine.close();
    },
  };
}
