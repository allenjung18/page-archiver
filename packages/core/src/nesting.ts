import { allElements, getAttr, parseWithin, type Document } from "./dom.ts";
import { UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";
import { RefusedUrlError } from "./page-url.ts";

export const FRAME_ATTRIBUTES = ["srcdoc", `${UNFETCHED_ATTRIBUTE_PREFIX}srcdoc`];
export const BROWSER_LEVELS = 513;
const MAX_LEVELS = 2000;
const MAX_FRAMES = 20;

function refuse(what: string): never {
  throw new RefusedUrlError(`the file holds ${what} one inside the other: it is not saved`);
}

export function parseBounded(markup: string, frames = 0): Document {
  if (frames > MAX_FRAMES) refuse(`more than ${MAX_FRAMES} frames`);
  return parseWithin(markup, MAX_LEVELS, () => refuse(`a page with more than ${MAX_LEVELS} elements`));
}

export function parseBoundedWithFrames(markup: string, frames = 0): Document {
  const doc = parseBounded(markup, frames);
  for (const el of allElements(doc)) {
    for (const name of FRAME_ATTRIBUTES) {
      const inner = getAttr(el, name);
      if (inner !== null) parseBoundedWithFrames(inner, frames + 1);
    }
  }
  return doc;
}
