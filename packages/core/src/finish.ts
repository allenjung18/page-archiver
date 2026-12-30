import { serializeDocument, type Document } from "./dom.ts";
import { sanitizeUntilStable, type Settled } from "./sanitize.ts";
import { finalizeStamp, stamp, type StampInfo } from "./stamp.ts";

export interface Finished extends Settled {
  sha256: string;
}

export function finishArchive(doc: Document, info: StampInfo): Finished {
  stamp(doc, info);
  const settled = sanitizeUntilStable(serializeDocument(doc));
  return { ...settled, ...finalizeStamp(settled.html) };
}
