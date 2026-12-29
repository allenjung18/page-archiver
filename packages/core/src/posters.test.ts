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
