import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringFrames, answers, FRAME_DEADLINE_MS } from "./answers.ts";

const never = () => new Promise<unknown>(() => undefined);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("answers", () => {
  it("waits for a frame once, and takes it back when it answers after all", async () => {
    let reply: (value: unknown) => void = () => undefined;
    const evaluate = vi.fn(() => new Promise<unknown>((resolve) => (reply = resolve)));
    const frame = { evaluate };
    const first = answers(frame);
    await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
    expect(await first).toBe(false);
    expect(await answers(frame), "asked again, with no time passing").toBe(false);
    expect(evaluate).toHaveBeenCalledOnce();
    reply(0);
    await vi.advanceTimersByTimeAsync(0);
    evaluate.mockResolvedValue(0);
    expect(await answers(frame)).toBe(true);
  });

  it("counts a refusal as an answer, and leaves no timer behind", async () => {
    expect(await answers({ evaluate: () => Promise.reject(new Error("Execution context was destroyed")) })).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("answeringFrames", () => {
  it("asks all the frames at once, and always keeps the page's own", async () => {
    const main = { evaluate: never };
    const ok = { evaluate: async () => 0 };
    const page = { mainFrame: () => main, frames: () => [main, { evaluate: never }, ok, { evaluate: never }] } as unknown as Page;
    const kept: unknown[] = [];
    const done = (async () => {
      for await (const frame of answeringFrames(page)) kept.push(frame);
    })();
    await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
    await done;
    expect(kept).toEqual([main, ok]);
  });

  it("passes over a frame that stopped answering while another was at work", async () => {
    let busy = false;
    const first = { evaluate: async () => 0 };
    const second = { evaluate: () => (busy ? never() : Promise.resolve(0)) };
    const page = { mainFrame: () => null, frames: () => [first, second] } as unknown as Page;
    const frames = answeringFrames(page);
    expect((await frames.next()).value).toBe(first);
    busy = true;
    const next = frames.next();
    await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
    expect((await next).done).toBe(true);
  });
});
