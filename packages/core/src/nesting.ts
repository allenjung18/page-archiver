import { allElements, getAttr, isDeeperThan, parseWithin, type Document } from "./dom.ts";
import { UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";
import { RefusedUrlError } from "./page-url.ts";

export const FRAME_ATTRIBUTES = ["srcdoc", `${UNFETCHED_ATTRIBUTE_PREFIX}srcdoc`];
const BROWSER_LEVELS = 513;
const MAX_LEVELS = 2000;
const MAX_FRAMES = 20;
const FREE_LEVELS = 100;
const MAX_LEVELS_IN_ALL = 20_000_000;

export interface Nesting {
  parse: (markup: string, frames?: number) => Document;
  parseWithFrames: (markup: string, frames?: number) => Document;
}

export function boundNesting(whole: "file" | "page"): Nesting {
  let inAll = 0;
  const refuse = (what: string): never => {
    throw new RefusedUrlError(`the ${whole} holds ${what}: it is not saved`);
  };
  const count = (open: number) => {
    if (open > MAX_LEVELS) refuse(`${whole === "file" ? "a page with " : ""}more than ${MAX_LEVELS} elements one inside the other`);
    inAll += Math.max(0, open - FREE_LEVELS);
    if (inAll > MAX_LEVELS_IN_ALL) refuse(`too many elements more than ${FREE_LEVELS} levels deep`);
  };
  const parse = (markup: string, frames = 0): Document => {
    if (frames > MAX_FRAMES) refuse(`more than ${MAX_FRAMES} frames one inside the other`);
    const doc = parseWithin(markup, count);
    if (isDeeperThan(doc, MAX_LEVELS)) count(MAX_LEVELS + 1);
    return doc;
  };
  const parseWithFrames = (markup: string, frames = 0): Document => {
    const doc = parse(markup, frames);
    for (const el of allElements(doc)) {
      for (const name of FRAME_ATTRIBUTES) {
        const inner = getAttr(el, name);
        if (inner !== null) parseWithFrames(inner, frames + 1);
      }
    }
    return doc;
  };
  return { parse, parseWithFrames };
}

export function tooDeepForReader(doc: Document): string | null {
  return isDeeperThan(doc, BROWSER_LEVELS) ? `no reader copy: the page has more than ${BROWSER_LEVELS} elements one inside the other` : null;
}
