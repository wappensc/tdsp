import { InMemoryMessengerPort } from "@tdsp/messenger-mock";
import { type MessengerPort, TransportSendError } from "@tdsp/messenger-port";
import {
  applyUpdate,
  createDocument,
  encodeDeletions,
  encodeStateVector,
  encodeUpdate,
  getFragment,
  getPlainText,
  insertPlainText,
  type ReconciledDocument,
} from "@tdsp/reconciliation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { decodeFrame, encodeEditFrame } from "./framing";
import {
  type DistributedMark,
  DocumentEngine,
  type DocumentEngineOptions,
  MIN_MESSAGE_BYTES,
  type PersistedControlState,
} from "./index";

/**
 * What an engine sends of restored content that its transport has accepted in part
 * (`DocumentEngine.distributed`, `restore.distributed`; SPECIFICATION.md SND-6, SND-8, SND-21): only
 * what lies beyond, and never less than what the others lack. The others here are every edit the
 * transport accepted, applied to a document of their own.
 */

const DOC = "doc-1";
/** Stands for a picture: large, and sent once. */
const PICTURE = new Uint8Array(60_000).map((_, i) => (i * 7919) % 251);
const OPTIONS: DocumentEngineOptions = {
  batchWindowMs: 100,
  creatorMemberId: "alice",
  syncPolicy: { minIntervalMs: 1_000 },
};

/** The transport as Alice's device has it: it takes, refuses for now or for good, or keeps her waiting. */
class Transport {
  readonly inner = new InMemoryMessengerPort();
  mode: "takes" | "offline" | "refuses" | "hangs" = "takes";
  /** Its largest message, if it has one. */
  maxBytes: number | undefined;
  readonly port: MessengerPort = {
    transportProfile: async () => {
      const profile = await this.inner.transportProfile();
      return this.maxBytes === undefined
        ? profile
        : { ...profile, bounds: { ...profile.bounds, maxBytes: this.maxBytes } };
    },
    createDocument: (documentId, creator) => this.inner.createDocument(documentId, creator),
    listChannels: (member) => this.inner.listChannels(member),
    receive: (documentId, member) => this.inner.receive(documentId, member),
    send: async (documentId, sender, payload) => {
      if (this.mode === "offline") throw new TransportSendError("unavailable", "no network");
      if (this.mode === "refuses" && decodeFrame(payload).kind === "edit") {
        throw new TransportSendError("rejected", "not permitted");
      }
      if (this.mode === "hangs") await new Promise(() => {});
      return this.inner.send(documentId, sender, payload);
    },
  };

  /** The updates of the edits the transport accepted, from the `from`th on. */
  async edits(from = 0): Promise<Uint8Array[]> {
    const updates: Uint8Array[] = [];
    for (const delivery of await this.inner.receive(DOC, "observer")) {
      const frame = decodeFrame(delivery.payload);
      if (frame.kind === "edit") updates.push(frame.update);
    }
    return updates.slice(from);
  }

  /** The document of someone who received everything the transport accepted. */
  async others(): Promise<ReconciledDocument> {
    const document = createDocument();
    for (const update of await this.edits()) applyUpdate(document, update);
    return document;
  }
}

interface Saved {
  readonly state: Uint8Array;
  readonly distributed: DistributedMark | undefined;
}

/** What an application persists of the content. */
const save = (engine: DocumentEngine): Saved => ({
  distributed: engine.distributed,
  state: encodeUpdate(engine.document),
});

const settle = (ms = 10_000) => vi.advanceTimersByTimeAsync(ms);

let transport: Transport;
let controlState: PersistedControlState;
const errors: unknown[] = [];

async function create(options: DocumentEngineOptions = {}): Promise<DocumentEngine> {
  return DocumentEngine.create(DOC, "alice", transport.port, (error) => errors.push(error), {
    ...OPTIONS,
    ...options,
    onControlStateChange: (state) => {
      controlState = state;
    },
  });
}

/** Alice's device with a text and a picture, all of it accepted. */
async function withPicture(): Promise<DocumentEngine> {
  const alice = await create();
  alice.edit((fragment) => insertPlainText(fragment, 0, "Plan"));
  await settle();
  alice.document.getMap("pictures").set("one", PICTURE);
  await settle();
  return alice;
}

/** Alice's device, started again from what was persisted. */
async function restart(saved: Saved): Promise<DocumentEngine> {
  return DocumentEngine.join(DOC, "alice", transport.port, (error) => errors.push(error), {
    ...OPTIONS,
    controlState,
    restore: {
      state: saved.state,
      readAt: Date.now(),
      ...(saved.distributed === undefined ? {} : { distributed: saved.distributed }),
    },
  });
}

const textNode = (engine: DocumentEngine) =>
  (getFragment(engine.document).get(0) as Y.XmlElement).get(0) as Y.XmlText;

async function expectEveryoneHolds(engine: DocumentEngine): Promise<void> {
  const others = await transport.others();
  expect(encodeStateVector(others)).toEqual(encodeStateVector(engine.document));
  expect(encodeDeletions(others)).toEqual(encodeDeletions(engine.document));
}

beforeEach(() => {
  vi.useFakeTimers();
  transport = new Transport();
  errors.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a start sends of its restored content what the transport has not accepted (restore.distributed, SND-8)", () => {
  it("nothing where nothing was unsent, and nothing is undistributed from the start", async () => {
    const saved = save(await withPicture());
    const before = (await transport.edits()).length;
    const again = await restart(saved);
    expect(again.hasUndistributedChanges).toBe(false);
    await settle();
    expect(await transport.edits(before)).toEqual([]);
    expect(again.distributed).toEqual(saved.distributed);
  });

  it("the whole state without it, and with one the profile does not read", async () => {
    const saved = save(await withPicture());
    for (const distributed of [undefined, { stateVector: new Uint8Array([0xff]) }]) {
      const before = (await transport.edits()).length;
      const again = await restart({ ...saved, distributed });
      expect(again.hasUndistributedChanges).toBe(true);
      expect(again.distributed).toBeUndefined();
      await settle();
      const sent = await transport.edits(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.length).toBeGreaterThan(PICTURE.length);
      expect(again.hasUndistributedChanges).toBe(false);
      expect(again.distributed).toEqual(saved.distributed);
    }
  });

  const CHANGES: ReadonlyArray<readonly [string, (engine: DocumentEngine) => void]> = [
    ["a word", (engine) => engine.edit((fragment) => insertPlainText(fragment, 4, " B"))],
    ["a deletion", (engine) => textNode(engine).delete(0, 2)],
    ["the deletion of the picture", (engine) => engine.document.getMap("pictures").delete("one")],
  ];
  const UNSENT: ReadonlyArray<readonly [string, Transport["mode"], number]> = [
    ["waiting for the quiet time", "takes", 0],
    ["being retried", "offline", 5_000],
    ["under way", "hangs", 5_000],
  ];
  for (const [change, make] of CHANGES) {
    it.each(UNSENT)(`only ${change} that was %s as it was persisted`, async (_name, mode, ms) => {
      const alice = await withPicture();
      transport.mode = mode;
      make(alice);
      await settle(ms);
      const saved = save(alice);
      transport.mode = "hangs"; // ended: nothing more leaves that engine
      const ended = transport;
      const before = (await transport.edits()).length;
      transport = new Transport();
      Object.assign(transport, { inner: ended.inner });

      const again = await restart(saved);
      expect(again.hasUndistributedChanges).toBe(true);
      await settle();
      const sent = await transport.edits(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.length).toBeLessThan(200);
      expect(again.hasUndistributedChanges).toBe(false);
      await expectEveryoneHolds(again);
    });
  }

  it("the whole of a change in pieces that stopped between two of them (SND-17)", {
    timeout: 60_000,
  }, async () => {
    transport.maxBytes = MIN_MESSAGE_BYTES;
    const alice = await withPicture();
    const before = (await transport.edits()).length;
    alice.document.transact(() => {
      for (let i = 0; i < 5; i++) {
        alice.document.getMap("pictures").set(`large ${i}`, new Uint8Array(1_000_000).fill(i));
      }
    });
    await settle(150); // the quiet time: the first piece goes, the next waits for the floor
    expect(await transport.edits(before)).toHaveLength(1);
    expect(alice.distributed?.deletions).toBeUndefined();
    transport.mode = "offline";
    await settle(5_000);
    expect(await transport.edits(before)).toHaveLength(1);
    const saved = save(alice);
    const inner = transport.inner;
    transport = new Transport(); // ended: nothing more leaves that engine
    Object.assign(transport, { inner, maxBytes: MIN_MESSAGE_BYTES });

    const again = await restart(saved);
    expect(again.hasUndistributedChanges).toBe(true);
    await settle(60_000);
    expect(again.document.getMap("pictures").size).toBe(6);
    expect(again.hasUndistributedChanges).toBe(false);
    await expectEveryoneHolds(again);
  });

  it("only what a final attempt could not send as the engine closed, though it is persisted after", async () => {
    const alice = await withPicture();
    transport.mode = "offline";
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    alice.dispose();
    await settle();
    const saved = save(alice);
    transport.mode = "takes";
    const before = (await transport.edits()).length;
    const again = await restart(saved);
    await settle();
    expect((await transport.edits(before)).map((update) => update.length < 200)).toEqual([true]);
    await expectEveryoneHolds(again);
  });

  it("nothing, once the final attempt went out", async () => {
    const alice = await withPicture();
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    alice.dispose();
    expect(alice.distributed?.deletions).toBeUndefined();
    await settle();
    const saved = save(alice);
    const before = (await transport.edits()).length;
    const again = await restart(saved);
    await settle();
    expect(await transport.edits(before)).toEqual([]);
    await expectEveryoneHolds(again);
  });

  it("nothing of what others wrote while it was away", async () => {
    const alice = await withPicture();
    await alice.setMembership("bob", "write");
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    const saved = save(alice);
    const ended = transport;
    ended.mode = "hangs";
    await settle();
    transport = new Transport();
    Object.assign(transport, { inner: ended.inner });
    const bob = await transport.others();
    const held = encodeStateVector(bob);
    bob.getMap("pictures").set("two", PICTURE);
    const update = Y.encodeStateAsUpdate(bob, held);
    await transport.inner.send(DOC, "bob", encodeEditFrame(DOC, update));
    const before = (await transport.edits()).length;

    const again = await restart(saved);
    await settle();
    expect(again.document.getMap("pictures").has("two")).toBe(true);
    expect((await transport.edits(before)).map((sent) => sent.length < 200)).toEqual([true]);
    await expectEveryoneHolds(again);
  });
});

describe("how far `distributed` goes", () => {
  it("not past a change that waits, whatever is accepted or received after it", async () => {
    const alice = await withPicture();
    const all = alice.distributed;
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    expect(alice.distributed).toEqual({ stateVector: all?.stateVector });
    await alice.setMembership("bob", "write"); // a decision goes ahead of the edit
    expect(alice.distributed).toEqual({ stateVector: all?.stateVector });
    await settle();
    expect(alice.distributed).toEqual({
      stateVector: encodeStateVector(alice.document),
      deletions: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it("is not held back by a decision of the creator's under way: that changes no content", async () => {
    const alice = await withPicture();
    const all = alice.distributed;
    transport.mode = "hangs";
    void alice.setMembership("bob", "write").catch(() => {});
    await settle();
    expect(alice.distributed).toEqual(all);
  });

  it("names none after a change refused for good, until a resync() went out (SND-8)", async () => {
    const alice = await withPicture();
    transport.mode = "refuses";
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    await settle();
    expect(alice.hasUndistributedChanges).toBe(true);
    expect(alice.distributed).toBeUndefined();
    transport.mode = "takes";
    alice.edit((fragment) => insertPlainText(fragment, 6, "C"));
    await settle();
    expect(alice.distributed).toBeUndefined(); // a later change accepted repairs nothing
    const saved = save(alice);
    const resynced = alice.resync();
    await settle();
    await resynced;
    expect(alice.distributed?.deletions).toBeDefined();

    const before = (await transport.edits()).length;
    const again = await restart(saved); // from before the resync(): the whole state goes
    await settle();
    expect((await transport.edits(before))[0]?.length).toBeGreaterThan(PICTURE.length);
    await expectEveryoneHolds(again);
  });

  it("names none, after a start that had one too, once a change was refused for good", async () => {
    const alice = await withPicture();
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    const saved = save(alice);
    alice.dispose();
    await settle();
    transport.mode = "offline";
    const again = await restart(saved);
    expect(again.distributed).toEqual(saved.distributed);
    again.edit((fragment) => insertPlainText(fragment, 6, "C"));
    await settle(5_000);
    transport.mode = "refuses";
    await settle(120_000);
    expect(again.hasUndistributedChanges).toBe(true);
    expect(again.distributed).toBeUndefined();
  });

  it("names none, and content stays undistributed, where a change was refused before the rest of a start went", async () => {
    const alice = await withPicture();
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    const saved = save(alice);
    alice.dispose();
    await settle();
    transport.mode = "offline";
    const again = await restart(saved);
    let nested: unknown = "end";
    for (let level = 0; level < 33; level++) nested = [nested];
    again.document.getMap("notes").set("deep", nested); // no receiver reads it (SND-26)
    transport.mode = "takes";
    const before = (await transport.edits()).length;
    await settle(60_000);
    expect(await transport.edits(before)).toHaveLength(1); // the rest went, without that change
    expect(again.hasUndistributedChanges).toBe(true);
    expect(again.distributed).toBeUndefined();
  });

  it("names none where the initial state could not be sent after the invitation, until it went (LIF-9, SND-20)", async () => {
    transport.mode = "offline";
    const alice = await create({ invitedFirst: true });
    expect(alice.distributed).toBeUndefined();
    transport.mode = "takes";
    await settle(60_000);
    expect(alice.distributed?.deletions).toBeDefined();
    await expectEveryoneHolds(alice);
  });

  it("read inside an observer, leaves out the change observed, and one an observer makes of another's", async () => {
    const alice = await withPicture();
    await alice.setMembership("bob", "write");
    await settle();
    const fragment = getFragment(alice.document);
    const seen: Saved[] = [];
    let answered = false;
    const observer = (_events: unknown, transaction: Y.Transaction) => {
      seen.push(save(alice));
      if (!transaction.local && !answered) {
        answered = true;
        insertPlainText(fragment, 0, ">"); // applied before anything is told of either change
        seen.push(save(alice));
      }
    };
    fragment.observeDeep(observer);
    alice.edit((f) => insertPlainText(f, 4, " B"));
    await settle();
    const bob = await transport.others();
    const held = encodeStateVector(bob);
    insertPlainText(getFragment(bob), 6, "ob");
    await transport.inner.send(DOC, "bob", encodeEditFrame(DOC, Y.encodeStateAsUpdate(bob, held)));
    const accepted = (await transport.edits()).length;
    transport.mode = "hangs"; // what the observer adds never goes out
    await alice.sync();
    expect(answered).toBe(true);
    fragment.unobserveDeep(observer);
    expect(seen.length).toBeGreaterThanOrEqual(3);

    const ended = transport;
    for (const saved of seen) {
      transport = new Transport();
      Object.assign(transport, { inner: ended.inner });
      const again = await restart(saved);
      await settle();
      await expectSomeoneLacksNothingOf(again);
    }
    expect((await transport.edits(accepted)).every((sent) => sent.length < 400)).toBe(true);
  });

  it("leaves out a change during which the engine was disposed of: it never goes out", async () => {
    const alice = await withPicture();
    const all = alice.distributed;
    const observer = () => alice.dispose();
    alice.fragment.observeDeep(observer);
    insertPlainText(alice.fragment, 4, " B");
    alice.fragment.unobserveDeep(observer);
    await settle();
    expect(getPlainText(getFragment(await transport.others()))).toBe("Plan");
    const saved = save(alice);
    expect(saved.distributed).toEqual({ stateVector: all?.stateVector });

    const again = await restart(saved);
    expect(again.hasUndistributedChanges).toBe(true);
    await settle();
    expect(getPlainText(again.fragment)).toBe("Plan B");
    await expectEveryoneHolds(again);
  });

  /** The others hold all of `engine`'s document, and may hold more. */
  async function expectSomeoneLacksNothingOf(engine: DocumentEngine): Promise<void> {
    const others = await transport.others();
    const before = [encodeStateVector(others), encodeDeletions(others)];
    applyUpdate(others, encodeUpdate(engine.document));
    expect([encodeStateVector(others), encodeDeletions(others)]).toEqual(before);
  }

  it("stays where it was, and nothing goes, while the restored client may not edit (CTL-13)", async () => {
    const alice = await withPicture();
    alice.edit((fragment) => insertPlainText(fragment, 4, " B"));
    const saved = save(alice);
    alice.dispose();
    await settle();
    const before = (await transport.edits()).length;
    const bob = await DocumentEngine.join(DOC, "bob", transport.port, () => {}, {
      ...OPTIONS,
      restore: { state: saved.state, distributed: saved.distributed as DistributedMark },
    });
    await settle();
    expect(bob.hasUndistributedChanges).toBe(true);
    expect(bob.distributed).toEqual({ stateVector: saved.distributed?.stateVector });
    expect(await transport.edits(before)).toEqual([]);
  });
});

describe("whenever the application persists and stops, the others miss nothing after the next start", () => {
  /** Reproducible numbers in [0, 1) (mulberry32). */
  function random(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  it("in 60 random runs of edits, deletions, outages, refusals, resyncs and stops", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
      transport = new Transport();
      let engine = await create();
      for (let step = 0; step < 40; step++) {
        const text = getPlainText(engine.fragment);
        const action = pick([
          "insert",
          "insert",
          "delete",
          "wait",
          "wait",
          "mode",
          "resync",
          "stop",
        ]);
        if (action === "insert") {
          const at = Math.floor(next() * (text.length + 1));
          engine.edit((fragment) => insertPlainText(fragment, at, pick(["a", "bc", "def"])));
        } else if (action === "delete" && text.length > 0) {
          textNode(engine).delete(Math.floor(next() * text.length), 1);
        } else if (action === "wait") {
          await settle(pick([50, 150, 1_200, 6_000]));
        } else if (action === "mode") {
          transport.mode = pick(["takes", "takes", "offline", "refuses", "hangs"]);
        } else if (action === "resync") {
          void engine.resync().catch(() => {});
        } else if (action === "stop") {
          const disposed = next() < 0.5;
          if (disposed) {
            engine.dispose();
            await settle(pick([0, 3_000]));
          }
          const saved = save(engine);
          const inner = transport.inner;
          transport.mode = "hangs"; // nothing more leaves the engine that ended
          transport = new Transport();
          Object.assign(transport, { inner });
          engine = await restart(saved);
        }
      }
      const saved = save(engine);
      const inner = transport.inner;
      transport.mode = "hangs";
      transport = new Transport();
      Object.assign(transport, { inner });
      const last = await restart(saved);
      await settle(120_000);
      const others = await transport.others();
      expect(getPlainText(getFragment(others)), `seed ${seed}`).toBe(getPlainText(last.fragment));
      expect(encodeStateVector(others), `seed ${seed}`).toEqual(encodeStateVector(last.document));
      expect(last.hasUndistributedChanges, `seed ${seed}`).toBe(false);
      last.dispose();
    }
  });
});
