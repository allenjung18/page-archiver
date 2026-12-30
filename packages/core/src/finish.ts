import { serializeDocument, type Document, type Element } from "./dom.ts";
import { sanitizeUntilStable } from "./sanitize.ts";
import { finalizeStamp, stamp, type StampInfo } from "./stamp.ts";

export interface Finished {
  doc: Document;
  html: string;
  sha256: string;
}

export function finishArchive(doc: Document, info: StampInfo, alsoClean?: (el: Element) => void): Finished {
  stamp(doc, info);
  const settled = sanitizeUntilStable(serializeDocument(doc), alsoClean);
  return { doc: settled.doc, ...finalizeStamp(settled.html) };
}
