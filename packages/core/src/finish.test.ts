import { expect, it } from "vitest";
import { parseDocument } from "./dom.ts";
import { finishArchive } from "./finish.ts";
import { verifyStamp } from "./stamp.ts";

it("removes a handler that only the written HTML shows, whatever cleaned the document before", () => {
  const doc = parseDocument(`<!doctype html><title>T</title><math><mtext><table><mglyph><style></math><img src onerror="x()"></style></mglyph></table></mtext></math>`);
  const { html } = finishArchive(doc, { sourceUrl: "https://made.test/p", canonicalUrl: null, capturedAt: new Date(0), captureId: undefined, toolVersion: "0.0.0", warnings: [] });
  expect(html).toContain(`<img src="">`);
  expect(verifyStamp(html)).toBe(true);
});
