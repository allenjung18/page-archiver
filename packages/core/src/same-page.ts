import type { Page } from "playwright";
import { FRAME_DEADLINE_MS, inTime } from "./answers.ts";
import { STALLED } from "./extras/shot.ts";

export type SamePage = <T>(make: () => Promise<T>) => Promise<T>;

export function holdPage(page: Pick<Page, "evaluateHandle">): SamePage {
  const held = page.evaluateHandle("({})");
  held.catch(() => undefined);
  return async (make) => {
    const made = await make();
    const still = held.then((mark) => mark.evaluate(() => true)).catch((err: Error) => {
      throw /execution context was destroyed|cannot find context/i.test(err.message) ? new Error("the page had moved on from the one in the archive") : err;
    });
    await inTime(still, FRAME_DEADLINE_MS, STALLED);
    return made;
  };
}
