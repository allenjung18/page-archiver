import type { Frame, Page } from "playwright";
import { MASK_DEADLINE_MS, SHOT_DEADLINES } from "./extras/shot.ts";

export const FRAME_DEADLINE_MS = MASK_DEADLINE_MS;
export const SNAPSHOT_DEADLINE_MS = MASK_DEADLINE_MS * SHOT_DEADLINES;

const silent = new WeakSet<object>();

export function inTime<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${deadlineMs / 1000} s`)), deadlineMs)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function answers(frame: { evaluate(script: string): Promise<unknown> }): Promise<boolean> {
  if (silent.has(frame)) return false;
  const reply = frame.evaluate("0").then(
    () => true,
    () => true,
  );
  const answered = await inTime(reply, FRAME_DEADLINE_MS).catch(() => false);
  if (!answered) {
    silent.add(frame);
    void reply.then(() => silent.delete(frame));
  }
  return answered;
}

export async function* answeringFrames(page: Page): AsyncGenerator<Frame> {
  const frames = page.frames();
  const main = page.mainFrame();
  const asked = (frame: Frame) => frame === main || answers(frame);
  await Promise.all(frames.map(asked));
  for (const frame of frames) if (await asked(frame)) yield frame;
}
