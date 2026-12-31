import type { Frame, Page } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS, SNAPSHOT_DEADLINE_MS } from "./answers.ts";
import { UNANSWERED } from "./extras/shot.ts";
import { capturePosterFrames } from "./posters.ts";

const BUNDLE = "";
const mask = { evaluate: async (ask: (m: object) => unknown) => ask({ count: 0, hidden: () => true, show: () => undefined }) };

function frame(ready: Promise<number>, seen: () => void): Frame {
  const video = {
    isVisible: async () => {
      seen();
      return false;
    },
  };
  return { isDetached: () => false, evaluate: async () => 0, evaluateHandle: async () => mask, locator: () => ({ evaluateAll: () => ready, nth: () => video }) } as unknown as Frame;
}

afterEach(() => {
  vi.useRealTimers();
});

it("passes over a frame that stops answering while its videos load, but waits for the page", async () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const main = frame(new Promise((resolve) => setTimeout(() => resolve(1), 2 * FRAME_DEADLINE_MS)), () => seen.push("main"));
  const stuck = frame(new Promise(() => undefined), () => seen.push("stuck"));
  const last = frame(Promise.resolve(1), () => seen.push("last"));
  const page = { frames: () => [main, stuck, last], mainFrame: () => main } as unknown as Page;
  const done = capturePosterFrames(page, BUNDLE, () => undefined);
  await vi.advanceTimersByTimeAsync(4 * FRAME_DEADLINE_MS);
  expect(await done).toBe(0);
  expect(seen).toEqual(["main", "last"]);
});

it.each(["isVisible", "evaluateHandle", "screenshot"])("does nothing more in a frame that stopped answering at %s", async (stuckAt) => {
  vi.useFakeTimers();
  const seen: string[] = [];
  let silent = false;
  let wake = () => undefined as void;
  const step = (name: string, value: unknown) => () => {
    seen.push(name);
    if (name !== stuckAt || silent) return Promise.resolve(value);
    silent = true;
    return new Promise((resolve) => (wake = () => resolve(value)));
  };
  const video = {
    isVisible: step("isVisible", true),
    boundingBox: async () => ({ width: 9, height: 9 }),
    evaluate: async (_: unknown, marks?: unknown) => (marks ? seen.push("marked") : true),
    evaluateHandle: step("evaluateHandle", { evaluate: async () => undefined, dispose: async () => undefined }),
    screenshot: step("screenshot", Buffer.from("png")),
  };
  const stuck = {
    isDetached: () => false,
    evaluateHandle: async () => mask,
    evaluate: () => (silent ? new Promise(() => undefined) : Promise.resolve(0)),
    locator: () => ({ evaluateAll: async () => 2, nth: () => video }),
  } as unknown as Frame;
  const last = frame(Promise.resolve(1), () => seen.push("last"));
  const done = capturePosterFrames({ frames: () => [stuck, last], mainFrame: () => null } as unknown as Page, BUNDLE, () => undefined);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_DEADLINE_MS + 3 * FRAME_DEADLINE_MS);
  expect(await done).toBe(0);
  expect(seen.splice(0).slice(-2)).toEqual([stuckAt, "last"]);
  wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(seen.filter((name) => name !== "evaluateHandle")).toEqual([]);
});

function shown(taken: () => Promise<Buffer>) {
  return {
    isVisible: async () => true,
    boundingBox: async () => ({ width: 9, height: 9 }),
    evaluate: async () => "a.mp4",
    evaluateHandle: async () => ({ evaluate: async () => undefined, dispose: async () => undefined }),
    screenshot: taken,
  };
}

it("takes no picture while a frame that may hold a secret field is silent, and waits for that frame once", async () => {
  vi.useFakeTimers();
  let taken = 0;
  const video = shown(async () => Buffer.from(`${++taken}`));
  const main = { ...frame(Promise.resolve(3), () => undefined), locator: () => ({ evaluateAll: async () => 3, nth: () => video }) } as unknown as Frame;
  const never = () => new Promise(() => undefined);
  const silent = { isDetached: () => false, evaluate: never, evaluateHandle: never } as unknown as Frame;
  const warnings: string[] = [];
  const done = capturePosterFrames({ frames: () => [main, silent], mainFrame: () => main } as unknown as Page, BUNDLE, (m) => warnings.push(m));
  await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
  expect(await Promise.race([done, "waiting"])).toBe(0);
  expect(taken).toBe(0);
  expect(warnings).toHaveLength(3);
  for (const w of warnings) expect(w).toContain(UNANSWERED);
});

it("shows the fields of the page again before it goes on from a frame given up", async () => {
  vi.useFakeTimers();
  let silent = false;
  let hidden = 0;
  const seen: number[] = [];
  const field = { evaluate: async (ask: (m: object) => unknown) => ask({ count: 1, hidden: () => true, show: () => void hidden-- }) };
  const holds = async () => {
    hidden++;
    return field;
  };
  const stuckVideo = shown(() => {
    silent = true;
    return new Promise((resolve) => setTimeout(() => resolve(Buffer.from("png")), 0.8 * FRAME_DEADLINE_MS));
  });
  const stuck = {
    isDetached: () => false,
    evaluate: () => (silent ? new Promise(() => undefined) : Promise.resolve(0)),
    evaluateHandle: async () => ({ evaluate: async () => (silent ? new Promise(() => undefined) : 0) }),
    locator: () => ({ evaluateAll: async () => 1, nth: () => stuckVideo }),
  } as unknown as Frame;
  const last = { ...frame(Promise.resolve(1), () => seen.push(hidden)), evaluateHandle: holds } as unknown as Frame;
  const done = capturePosterFrames({ frames: () => [stuck, last], mainFrame: () => null } as unknown as Page, BUNDLE, () => undefined).then(() => seen.push(hidden));
  await vi.advanceTimersByTimeAsync(3 * FRAME_DEADLINE_MS);
  await done;
  expect(seen).toEqual([0, 0]);
});

it.each([
  ["data:video/mp4;base64,czNjcmV0", "video data:video/mp4;base64: no poster frame (no picture)"],
  ["http://a.test/v.mp4", "video http://a.test/v.mp4: no poster frame (no picture)"],
  ["", "video #1: no poster frame (no picture)"],
])("names a video at %j without what a data: address holds", async (src, warning) => {
  const video = { ...shown(() => Promise.reject(new Error("no picture"))), evaluate: async (ask: (v: object) => unknown) => ask({ readyState: 2, currentSrc: "", src }) || src };
  const main = { ...frame(Promise.resolve(1), () => undefined), locator: () => ({ evaluateAll: async () => 1, nth: () => video }) } as unknown as Frame;
  const warnings: string[] = [];
  await capturePosterFrames({ frames: () => [main], mainFrame: () => main } as unknown as Page, BUNDLE, (m) => warnings.push(m));
  expect(warnings).toEqual([warning]);
});
