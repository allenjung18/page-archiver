import type { Page } from "playwright";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS } from "./answers.ts";
import { STALLED } from "./extras/shot.ts";
import { holdPage } from "./same-page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it.each([
  ["stops answering", () => new Promise(() => undefined), STALLED],
  ["crashes", () => Promise.reject(new Error("Target crashed")), "Target crashed"],
])("a copy of a page that %s once it is made is dropped, for that reason", async (_, evaluate, why) => {
  const page = { evaluateHandle: async () => ({ evaluate }) } as unknown as Page;
  const failed = holdPage(page)(async () => "copy").catch((err: Error) => err.message);
  await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
  expect(await failed).toBe(why);
});
