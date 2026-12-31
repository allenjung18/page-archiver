import type { Frame, Page } from "playwright";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS } from "./answers.ts";
import { STALLED } from "./extras/shot.ts";
import { holdFrames, holdPage } from "./same-page.ts";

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

const gone = async () => { throw new Error("Execution context was destroyed"); };
const never = () => new Promise<never>(() => undefined);

it.each<[string, { archived?: boolean; ask?: () => Promise<unknown>; box?: { width: number; height: number } | null }, string[]]>([
  ["names one that opened another page", {}, ["http://a.test/"]],
  ["passes over one that was not archived", { archived: false }, []],
  ["passes over one still on its page", { ask: async () => true }, []],
  ["passes over one that does not answer", { ask: never }, []],
  ["passes over one that is one pixel high", { box: { width: 300, height: 1 } }, []],
  ["passes over one that is one pixel wide", { box: { width: 1, height: 300 } }, []],
  ["passes over one with no box", { box: null }, []],
])("of the frames that navigated, %s", async (_, { archived = true, ask = gone, box = { width: 300, height: 150 } }, expected) => {
  let navigated: (frame: Frame) => void = () => undefined;
  const frames = holdFrames({ on: (_event: string, fn: (frame: Frame) => void) => void (navigated = fn) } as never);
  const frame = { evaluateHandle: async () => ({ evaluate: ask }), frameElement: async () => ({ boundingBox: async () => box }) } as unknown as Frame;
  const hold = frames.mark(frame);
  if (archived) hold("http://a.test/");
  navigated(frame);
  const named = frames.replacedInView();
  await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
  expect(await named).toEqual(expected);
});
