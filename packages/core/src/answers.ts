import type { Frame, Page } from "playwright";
import { MASK_DEADLINE_MS, SHOT_DEADLINES, STALLED } from "./extras/shot.ts";

export const FRAME_DEADLINE_MS = MASK_DEADLINE_MS;
export const SNAPSHOT_DEADLINE_MS = MASK_DEADLINE_MS * SHOT_DEADLINES;
export const PAGE_DEADLINE_MS = SNAPSHOT_DEADLINE_MS;
export const ASK_AGAIN_MS = 1000;
export const STOPPED = `${STALLED}: one of its scripts may be running without end`;

interface Answering {
  evaluate(script: string): Promise<unknown>;
}

const silent = new WeakSet<object>();

export function inTime<T>(work: Promise<T>, deadlineMs: number, why = `no answer within ${deadlineMs / 1000} s`): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(why)), deadlineMs)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function answers(frame: Answering): Promise<boolean> {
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

export function whileAnswering<T>(frame: Answering, work: (wanted: () => boolean) => Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const lost = new Promise<never>((_, reject) => {
    const ask = () => {
      const reply = frame.evaluate("0").catch(() => undefined);
      inTime(reply, deadlineMs).then(
        () => {
          if (!over) timer = setTimeout(ask, ASK_AGAIN_MS);
        },
        () => reject(new Error(STOPPED)),
      );
    };
    ask();
  });
  return Promise.race([work(() => !over), lost]).finally(() => {
    over = true;
    clearTimeout(timer);
  });
}

export function inFrame<T>(page: Page, frame: Frame, work: (wanted: () => boolean) => Promise<T>): Promise<T> {
  return frame === page.mainFrame() ? work(() => true) : whileAnswering(frame, work, FRAME_DEADLINE_MS);
}

export async function* answeringFrames(page: Page): AsyncGenerator<Frame> {
  const frames = page.frames();
  const main = page.mainFrame();
  const asked = (frame: Frame) => frame === main || answers(frame);
  await Promise.all(frames.map(asked));
  for (const frame of frames) if (await asked(frame)) yield frame;
}
