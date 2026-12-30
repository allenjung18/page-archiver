import { serializeDocument, type Document } from "./dom.ts";
import { sanitizeUntilStable } from "./sanitize.ts";
import { finalizeStamp, stamp, type StampInfo } from "./stamp.ts";

export interface Finished {
  doc: Document;
  html: string;
  sha256: string;
}

export function finishArchive(doc: Document, info: StampInfo): Finished {
  stamp(doc, info);
  const settled = sanitizeUntilStable(serializeDocument(doc));
  return { doc: settled.doc, ...finalizeStamp(settled.html) };
}
