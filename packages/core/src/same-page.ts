import type { Frame, Page } from "playwright";
import { FRAME_DEADLINE_MS, inTime } from "./answers.ts";
import { STALLED } from "./extras/shot.ts";

export type SamePage = <T>(make: () => Promise<T>) => Promise<T>;

export interface HeldFrames {
  mark(frame: Frame): () => void;
  replacedInView(): Promise<string[]>;
}

function replaced(err: Error): boolean {
  return /execution context was destroyed|cannot find context/i.test(err.message);
}

export function holdFrames(page: Pick<Page, "on">): HeldFrames {
  const held = new Map<Frame, { url: string; mark: Promise<{ evaluate(fn: () => boolean): Promise<unknown> }> }>();
  const navigated = new Set<Frame>();
  page.on("framenavigated", (frame) => void navigated.add(frame));

  const showsAnother = async (frame: Frame): Promise<boolean> => {
    const lost = held.get(frame)!.mark.then((mark) => mark.evaluate(() => true)).then(() => false, replaced);
    if (!(await inTime(lost, FRAME_DEADLINE_MS).catch(() => false))) return false;
    const box = await inTime(frame.frameElement().then((el) => el.boundingBox()), FRAME_DEADLINE_MS).catch(() => null);
    return box !== null && box.width > 1 && box.height > 1;
  };

  return {
    mark(frame) {
      const url = frame.url();
      const mark = frame.evaluateHandle("({})");
      mark.catch(() => undefined);
      return () => void held.set(frame, { url, mark });
    },
    async replacedInView() {
      const frames = [...navigated].filter((frame) => held.has(frame));
      const shown = await Promise.all(frames.map(showsAnother));
      return frames.filter((_, i) => shown[i]).map((frame) => held.get(frame)!.url);
    },
  };
}

export function holdPage(page: Pick<Page, "evaluateHandle">): SamePage {
  const held = page.evaluateHandle("({})");
  held.catch(() => undefined);
  return async (make) => {
    const made = await make();
    const still = held.then((mark) => mark.evaluate(() => true)).catch((err: Error) => {
      throw replaced(err) ? new Error("the page had moved on from the one in the archive") : err;
    });
    await inTime(still, FRAME_DEADLINE_MS, STALLED);
    return made;
  };
}
