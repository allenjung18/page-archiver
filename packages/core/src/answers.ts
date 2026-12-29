import type { Frame, Page } from "playwright";
import { MASK_DEADLINE_MS } from "./extras/shot.ts";

export const FRAME_DEADLINE_MS = MASK_DEADLINE_MS;

const silent = new WeakSet<object>();

export async function answers(frame: { evaluate(script: string): Promise<unknown> }, deadlineMs = FRAME_DEADLINE_MS): Promise<boolean> {
  if (silent.has(frame)) return false;
  const reply = frame.evaluate("0").then(
    () => true,
    () => true,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), deadlineMs)));
  const answered = await Promise.race([reply, late]);
  clearTimeout(timer);
  if (!answered) {
    silent.add(frame);
    void reply.then(() => silent.delete(frame));
  }
  return answered;
}

export async function answeringFrames(page: Page): Promise<Frame[]> {
  const frames = page.frames();
  const main = page.mainFrame();
  const answered = await Promise.all(frames.map((frame) => frame === main || answers(frame)));
  return frames.filter((_, i) => answered[i]);
}
