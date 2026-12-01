/**
 * A desktop window's draft image writes and reads across "Clear local app
 * state": the real preferences under the real `DesktopStateService`, and the
 * real main image store fenced by its ledger. A write carries the clear
 * revision its operation began under, and a reply answered under another
 * returns and publishes nothing.
 */
import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFreshIndexedDb } from "@/lib/composer/__tests__/fake-idb";
import {
  installRealDraftImages,
  realDraftImagesMain,
  type RealDraftImagesMain,
} from "@/lib/composer/__tests__/real-draft-images-main";
import {
  DesktopStateTestMain,
  type DesktopStateTestBridge,
} from "@/lib/persist/__tests__/desktop-state-test-bridge";

type ImageStore = typeof import("@/lib/composer/landing-image-store");

let main: DesktopStateTestMain;
let images: RealDraftImagesMain;

function imageBytes(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

/** A window: its preferences opened over `bridge`, then its image store. */
async function openWindow(bridge: DesktopStateTestBridge): Promise<ImageStore> {
  vi.resetModules();
  const preferences = await import("@/lib/persist/preference-storage");
  await preferences.openDesktopPreferences(bridge);
  const store = await import("@/lib/composer/landing-image-store");
  await store.awaitLandingImageSizes();
  return store;
}

beforeEach(async () => {
  installFreshIndexedDb();
  main = await DesktopStateTestMain.create();
  images = await realDraftImagesMain(main.directory, main.service);
  installRealDraftImages(images, "window-0");
});

afterEach(async () => {
  images.store.dispose();
  await main.close();
});

describe("draft image writes across a Clear", () => {
  it("publishes nothing from a put main stored before the clear and answered after it", async () => {
    const store = await openWindow(main.bridge);
    const bytes = imageBytes("answered after the clear");
    let answer = (): void => undefined;
    images.heldPut = new Promise((resolve) => {
      answer = resolve;
    });

    const writing = store.startImageWrite().put(bytes);
    await vi.waitUntil(() => images.answered.puts === 1);
    await main.service.clear({ requestId: "clear-1" });
    answer();

    await expect(writing).rejects.toBeInstanceOf(
      store.LandingImageWriteSuperseded,
    );
    const hash = await store.sha256Hex(bytes);
    expect(store.hasLandingImageBytes(hash)).toBe(false);
    expect(store.sessionImageBytes(hash)).toBeNull();
    await images.store.clearCompleted();
    expect(await readdir(images.directory)).toEqual(["cleared.json"]);
  });

  it("refuses a job paused before its put, and stores one begun after the clear", async () => {
    const store = await openWindow(main.bridge);
    const paused = store.startImageWrite();

    await main.service.clear({ requestId: "clear-1" });

    await expect(
      paused.put(imageBytes("prepared across the clear")),
    ).rejects.toBeInstanceOf(store.LandingImageWriteSuperseded);
    const after = imageBytes("pasted after the clear");
    const hash = await store.startImageWrite().put(after);
    expect(store.hasLandingImageBytes(hash)).toBe(true);
    expect((await readdir(images.directory)).sort()).toEqual(
      ["cleared.json", hash].sort(),
    );
  });

  it("returns and publishes nothing from a read main answered before the clear", async () => {
    const store = await openWindow(main.bridge);
    const bytes = imageBytes("read across the clear");
    const hash = await store.startImageWrite().put(bytes);
    // Only main has it now, as for a draft restored at start.
    store.releaseSession(hash);
    let answer = (): void => undefined;
    images.heldGet = new Promise((resolve) => {
      answer = resolve;
    });
    const gets = images.answered.gets;

    const reading = store.getImageBytes(hash);
    await vi.waitUntil(() => images.answered.gets === gets + 1);
    await main.service.clear({ requestId: "clear-1" });
    answer();

    expect(await reading).toBeUndefined();
    expect(store.hasLandingImageBytes(hash)).toBe(false);
  });

  it("refuses a job begun before the window's first open answered, when a clear came in between", async () => {
    const bridge = main.openWindow("window-0");
    const open = bridge.open.bind(bridge);
    let refusedOnce = false;
    bridge.open = (request) => {
      if (refusedOnce) return open(request);
      refusedOnce = true;
      return Promise.reject(new Error("main is not answering yet"));
    };
    // The sibling's clear reaches this window only after its retried open.
    bridge.holdCleared = true;
    vi.resetModules();
    const preferences = await import("@/lib/persist/preference-storage");
    await preferences.openDesktopPreferences(bridge);
    const store = await import("@/lib/composer/landing-image-store");
    const early = store.startImageWrite();

    await main.service.clear({ requestId: "sibling-clear" });
    const known: number[] = [];
    preferences.subscribeDesktopClearRevision((revision) => {
      known.push(revision);
    });
    await vi.waitUntil(() => known.length > 0, { timeout: 2_000 });
    bridge.releaseCleared();

    await expect(
      early.put(imageBytes("begun before the open answered")),
    ).rejects.toBeInstanceOf(store.LandingImageWriteSuperseded);
    await images.store.clearCompleted();
    expect(await readdir(images.directory)).toEqual(["cleared.json"]);
    const hash = await store
      .startImageWrite()
      .put(imageBytes("begun once the window knew"));
    expect(await readdir(images.directory)).toContain(hash);
  });
});
