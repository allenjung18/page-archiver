import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringFrames, answers, FRAME_DEADLINE_MS, PAGE_DEADLINE_MS, STOPPED, whileAnswering } from "./answers.ts";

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

describe("whileAnswering", () => {
  const LIMIT = 3000;

  it("allows a page a minute of silence", () => {
    expect(PAGE_DEADLINE_MS).toBe(60_000);
  });

  it.each([
    ["answers", async () => 0],
    ["refuses", () => Promise.reject(new Error("Execution context was destroyed"))],
    ["is busy for less than the limit each time", () => new Promise((resolve) => setTimeout(resolve, LIMIT - 1))],
  ])("lets work go on for as long as the page %s", async (_, evaluate) => {
    const work = () => new Promise((resolve) => setTimeout(() => resolve("done"), 20 * LIMIT));
    const result = whileAnswering({ evaluate }, work, LIMIT);
    await vi.advanceTimersByTimeAsync(20 * LIMIT);
    expect(await result).toBe("done");
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when the work ends between two questions", async () => {
    const result = whileAnswering({ evaluate: async () => 0 }, () => new Promise((resolve) => setTimeout(resolve, 10)), LIMIT);
    await vi.advanceTimersByTimeAsync(10);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up once the page has been silent for the limit", async () => {
    let evaluate: () => Promise<unknown> = async () => 0;
    const failed = vi.fn();
    void whileAnswering({ evaluate: () => evaluate() }, never, LIMIT).catch(failed);
    await vi.advanceTimersByTimeAsync(5 * LIMIT);
    evaluate = never;
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(failed).toHaveBeenCalledWith(new Error(STOPPED));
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
