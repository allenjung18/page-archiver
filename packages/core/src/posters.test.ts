import type { Frame, Page } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS } from "./answers.ts";
import { capturePosterFrames } from "./posters.ts";

function frame(ready: Promise<number>, seen: () => void): Frame {
  const video = {
    isVisible: async () => {
      seen();
      return false;
    },
  };
  return { isDetached: () => false, evaluate: async () => 0, locator: () => ({ evaluateAll: () => ready, nth: () => video }) } as unknown as Frame;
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
  const done = capturePosterFrames(page, () => undefined);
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
    evaluate: () => (silent ? new Promise(() => undefined) : Promise.resolve(0)),
    locator: () => ({ evaluateAll: async () => 2, nth: () => video }),
  } as unknown as Frame;
  const last = frame(Promise.resolve(1), () => seen.push("last"));
  const done = capturePosterFrames({ frames: () => [stuck, last], mainFrame: () => null } as unknown as Page, () => undefined);
  await vi.advanceTimersByTimeAsync(3 * FRAME_DEADLINE_MS);
  expect(await done).toBe(0);
  expect(seen.splice(0).slice(-2)).toEqual([stuckAt, "last"]);
  wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(seen.filter((name) => name !== "evaluateHandle")).toEqual([]);
});
