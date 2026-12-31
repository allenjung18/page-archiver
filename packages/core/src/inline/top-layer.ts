import { TOP_LAYER_ATTRIBUTE } from "@page-archiver/serializer";
import postcss from "postcss";
import { allElements, hasAttr, setStyleText, textOf, type Document } from "../dom.ts";

const STATES: Readonly<Record<string, string>> = { ":popover-open": "popover", ":modal": "modal" };
const OPEN_STATE = /:(?:popover-open|modal)(?![\w\\-]|[^\0-\x7f])/i;
const TOKEN = new RegExp(String.raw`"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|\\[^]|::[\w-]+|${OPEN_STATE.source}`, "gi");

function alsoMarked(selector: string): string {
  return selector.replace(TOKEN, (token) => {
    const state = STATES[token.toLowerCase()];
    return state ? `:is(${token},[${TOP_LAYER_ATTRIBUTE}=${state}])` : token;
  });
}

export function matchTopLayer(doc: Document): void {
  const elements = allElements(doc);
  if (!elements.some((el) => hasAttr(el, TOP_LAYER_ATTRIBUTE))) return;
  for (const el of elements) {
    if (el.tagName !== "style" || !OPEN_STATE.test(textOf(el))) continue;
    try {
      const root = postcss.parse(textOf(el), { from: undefined, map: false });
      root.walkRules((rule) => {
        rule.selector = alsoMarked(rule.selector);
      });
      root.walkAtRules("scope", (rule) => {
        rule.params = alsoMarked(rule.params);
      });
      setStyleText(el, root.toString());
    } catch {
      continue;
    }
  }
}
