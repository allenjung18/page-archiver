import type { Frame, Page } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS } from "./answers.ts";
import { dismissConsent } from "./consent.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("passes over a frame that stops answering while its buttons are looked for, but waits for the page", async () => {
  vi.useFakeTimers();
  const page = { waitForTimeout: async () => undefined } as unknown as Page;
  const frame = (isVisible: () => Promise<boolean>, evaluate: () => Promise<unknown>) =>
    ({ page: () => page, evaluate, locator: () => ({ first: () => ({ isVisible, click: async () => undefined }) }) }) as unknown as Frame;
  const never = () => new Promise<never>(() => undefined);
  let silent = false;
  const main = frame(() => new Promise((resolve) => setTimeout(() => resolve(true), 2 * FRAME_DEADLINE_MS)), never);
  const stuck = frame(() => ((silent = true), never()), () => (silent ? never() : Promise.resolve(0)));
  const last = frame(async () => true, async () => 0);
  Object.assign(page, { frames: () => [main, stuck, last], mainFrame: () => main });
  const clicked = dismissConsent(page, ["#no"]);
  await vi.advanceTimersByTimeAsync(5 * FRAME_DEADLINE_MS);
  expect(await clicked).toEqual(["#no", "#no"]);
});
