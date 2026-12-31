import { expect, it } from "vitest";
import { parseDocument, serializeDocument } from "../dom.ts";
import { matchTopLayer } from "./top-layer.ts";

const POPOVER = "[data-page-archiver-top-layer=popover]";
const MODAL = "[data-page-archiver-top-layer=modal]";
const styled = (css: string, body: string) => `<html><head></head><body><div><template shadowrootmode="open"><style>${css}</style></template></div><style>${css}</style>${body}</body></html>`;

it.each([
  ["#m:popover-open { top: 0 }", `#m:is(:popover-open,${POPOVER}) { top: 0 }`],
  ["@media all { a, dialog:MODAL > p { top: 0 } }", `@media all { a, dialog:is(:MODAL,${MODAL}) > p { top: 0 } }`],
  ["p:not(:popover-open):modal{}", `p:not(:is(:popover-open,${POPOVER})):is(:modal,${MODAL}){}`],
  ["@scope (dialog:modal) { p { top: 0 } }", `@scope (dialog:is(:modal,${MODAL})) { p { top: 0 } }`],
  ["a:modal{}\n/*# sourceMappingURL=data:application/json;base64,e30x */", `a:is(:modal,${MODAL}){}\n/*# sourceMappingURL=data:application/json;base64,e30x */`],
  [`[title=":modal"], [title=':modal'], .a\\:modal, :modal-x, ::modal, :modal\\31 { --a: :modal }`, null],
  ["a:modal { b", null],
])("in a page with an open dialog, a rule reads %s as the saved mark too", (css, expected) => {
  const doc = parseDocument(styled(css, `<dialog data-page-archiver-top-layer="modal"></dialog>`));
  matchTopLayer(doc);
  expect(serializeDocument(doc)).toBe(styled(expected ?? css, `<dialog data-page-archiver-top-layer="modal"></dialog>`));
});

it("leaves the styles of a page with nothing in the top layer as they are", () => {
  const html = styled("dialog:modal { top: 0 }", "<dialog></dialog>");
  const doc = parseDocument(html);
  matchTopLayer(doc);
  expect(serializeDocument(doc)).toBe(html);
});
