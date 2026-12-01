import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_STATE_ROUTES } from "../../desktop-state/desktop-state-routes";
import { DesktopStateService } from "../../desktop-state/desktop-state-service";
import {
  createTrackedFs,
  FakeClock,
  FsControl,
  RecordingLogger,
} from "../../desktop-state/__tests__/desktop-state-test-support";
import { DraftImageStore } from "../draft-image-store";

/** The store's own file operations, which a test can hold or fail. */
const storeFs = vi.hoisted(() => ({
  holdOpen: null as ((path: string) => Promise<void> | null) | null,
  failUnlink: null as ((path: string) => boolean) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const held = storeFs.holdOpen?.(String(args[0])) ?? null;
      if (held !== null) await held;
      return actual.open(...args);
    },
    unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
      if (storeFs.failUnlink?.(String(path)) === true) {
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      return actual.unlink(path);
    },
  };
});

function image(text: string): { hash: string; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  return { hash: createHash("sha256").update(bytes).digest("hex"), bytes };
}

interface Launch {
  readonly service: DesktopStateService;
  readonly images: DraftImageStore;
}

let root: string;
let clock: FakeClock;
let control: FsControl;

/** What desktop startup builds over the same folder: the service, then the image store. */
async function launch(): Promise<Launch> {
  const service = new DesktopStateService({
    directory: root,
    routes: DESKTOP_STATE_ROUTES,
    fs: createTrackedFs(control),
    clock,
    logger: new RecordingLogger(),
  });
  await service.load();
  const images = new DraftImageStore({
    directory: join(root, "draft-images"),
    logger: new RecordingLogger(),
    ledger: service,
    clock,
  });
  await images.load();
  return { service, images };
}

function revisionOf(service: DesktopStateService): number {
  const fence = service.clearFence();
  if (fence === null) throw new Error("the ledger is not read");
  return fence.revision;
}

async function folder(): Promise<string[]> {
  return (await readdir(join(root, "draft-images"))).sort();
}

/** Lets every queued file operation and promise turn run. */
async function quiet(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function settledFlag(promise: Promise<unknown>): { settled: boolean } {
  const flag = { settled: false };
  void promise.then(
    () => {
      flag.settled = true;
    },
    () => {
      flag.settled = true;
    },
  );
  return flag;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "draft-image-clear-"));
  clock = new FakeClock(1_000);
  control = new FsControl();
  storeFs.holdOpen = null;
  storeFs.failUnlink = null;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("draft images across a Clear", () => {
  it("deletes every pre-Clear image and the import record, and a restart serves none of them", async () => {
    const pasted = image("pasted before the clear");
    const first = await launch();
    const before = revisionOf(first.service);
    await first.images.put(pasted.hash, pasted.bytes, before);
    await first.images.markImported("window-1", before);

    await first.service.clear({ requestId: "clear-1" });
    await first.images.clearCompleted();

    expect(await folder()).toEqual(["cleared.json"]);
    first.images.dispose();
    const second = await launch();
    expect(await second.images.get(pasted.hash)).toBeNull();
    expect((await second.images.list()).images).toEqual([]);
    expect(await second.images.legacyImport()).toEqual({ kind: "retired" });
  });

  it("refuses a write held before the Clear, and deletes one already writing when it was accepted", async () => {
    const writing = image("writing when the clear is accepted");
    const queued = image("queued behind it");
    const after = image("pasted after the clear");
    const first = await launch();
    const before = revisionOf(first.service);
    let release: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = false;
    storeFs.holdOpen = (path) => {
      if (!basename(path).startsWith(`${writing.hash}.`)) return null;
      reached = true;
      return holding;
    };

    const inTurn = first.images.put(writing.hash, writing.bytes, before);
    await vi.waitUntil(() => reached);
    const waiting = first.images.put(queued.hash, queued.bytes, before);
    await first.service.clear({ requestId: "clear-1" });
    const cleared = revisionOf(first.service);
    release();

    expect(await inTurn).toEqual({ kind: "stored" });
    expect(await waiting).toEqual({ kind: "fenced", revision: cleared });
    await first.images.clearCompleted();
    expect(await folder()).toEqual(["cleared.json"]);
    expect(await first.images.put(after.hash, after.bytes, cleared)).toEqual({
      kind: "stored",
    });

    first.images.dispose();
    const second = await launch();
    expect(await second.images.get(writing.hash)).toBeNull();
    expect(await second.images.get(queued.hash)).toBeNull();
    expect(await second.images.get(after.hash)).toEqual(
      Buffer.from(after.bytes),
    );
  });

  it("retries a deletion that failed, holding a post-Clear write until it succeeds", async () => {
    const stuck = image("could not be deleted at first");
    const after = image("pasted after the clear");
    const first = await launch();
    await first.images.put(stuck.hash, stuck.bytes, revisionOf(first.service));
    storeFs.failUnlink = (path) => basename(path) === stuck.hash;

    await first.service.clear({ requestId: "clear-1" });
    await expect(first.images.clearCompleted()).rejects.toThrow(
      "could not be deleted",
    );
    const write = first.images.put(
      after.hash,
      after.bytes,
      revisionOf(first.service),
    );
    const written = settledFlag(write);
    await quiet();
    expect(written.settled).toBe(false);
    expect(await folder()).toContain(stuck.hash);

    storeFs.failUnlink = null;
    clock.advance(250);

    expect(await write).toEqual({ kind: "stored" });
    expect(await folder()).toEqual(["cleared.json", after.hash].sort());
  });

  it("finishes a deletion a quit interrupted at the next start, before serving anything", async () => {
    const stuck = image("left behind by the quit");
    const first = await launch();
    await first.images.put(stuck.hash, stuck.bytes, revisionOf(first.service));
    storeFs.failUnlink = (path) => basename(path) === stuck.hash;
    await first.service.clear({ requestId: "clear-1" });
    await expect(first.images.clearCompleted()).rejects.toThrow();
    first.images.dispose();
    storeFs.failUnlink = null;

    const second = await launch();

    expect(await second.images.get(stuck.hash)).toBeNull();
    expect(await folder()).toEqual(["cleared.json"]);
  });

  it("keeps the legacy import open across a sign-out's scoped delete, and retires it at a Clear", async () => {
    const first = await launch();
    await first.service.retireAccount({
      requestId: "retire-1",
      accountId: "account-1",
      accepted: () => undefined,
    });
    await first.service.flush();

    const open = await first.images.legacyImport();
    expect(open.kind).toBe("importable");

    await first.service.clear({ requestId: "clear-1" });
    expect(await first.images.legacyImport()).toEqual({ kind: "retired" });
    expect(
      await first.images.markImported(
        "window-1",
        open.kind === "importable" ? open.revision : -1,
      ),
    ).toEqual({ kind: "fenced", revision: revisionOf(first.service) });
    first.images.dispose();

    const second = await launch();
    expect(await second.images.legacyImport()).toEqual({ kind: "retired" });
  });

  it("holds the legacy import while the ledger is unreadable, and answers it once the ledger reads", async () => {
    const first = await launch();
    await first.service.retireAccount({
      requestId: "retire-1",
      accountId: "account-1",
      accepted: () => undefined,
    });
    await first.service.flush();
    first.images.dispose();
    control.readFileError = (path) =>
      basename(path) === "import.json"
        ? Object.assign(new Error("i/o error"), { code: "EIO" })
        : null;

    const second = await launch();
    expect(second.service.clearFence()).toBeNull();
    const asked = second.images.legacyImport();
    const answered = settledFlag(asked);
    await quiet();
    expect(answered.settled).toBe(false);

    control.readFileError = () => null;
    for (let step = 0; step < 20 && !answered.settled; step += 1) {
      clock.advance(60_000);
      await quiet();
    }

    expect(await asked).toEqual({
      kind: "importable",
      revision: revisionOf(second.service),
      imported: [],
    });
  });
});
