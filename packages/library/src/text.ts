import { parse } from "parse5";
import type { DefaultTreeAdapterTypes as T } from "parse5";

const SKIPPED = new Set(["head", "script", "style", "noscript", "svg", "math", "iframe", "object", "embed", "canvas"]);
const BREAKS = new Set(
  (
    "address article aside blockquote body br caption center dd details dialog dir div dl dt fieldset figcaption figure footer form frameset h1 h2 h3 h4 h5 h6 header hgroup hr legend li listing main menu nav noframes ol p plaintext pre search section summary table tbody td tfoot th thead tr ul xmp " +
    "button input meter optgroup option output progress rp rt select textarea"
  ).split(" "),
);
export const MAX_TEXT = 2 * 1024 * 1024;

const contentOf = (el: T.Element): T.ParentNode => (el.tagName === "template" ? (el as T.Template).content : el);
const breaksWords = (el: T.Element): boolean => BREAKS.has(el.tagName) || el.tagName.includes("-");

function collect(root: T.ParentNode): string[] {
  const out: string[] = [];
  const left: Array<T.ChildNode | string> = [...root.childNodes].reverse();
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if (typeof next === "string") out.push(next);
    else if (next.nodeName === "#text") out.push((next as T.TextNode).value);
    else if ("tagName" in next && !SKIPPED.has(next.tagName)) {
      if (breaksWords(next)) {
        out.push(" ");
        left.push(" ");
      }
      for (const child of [...contentOf(next).childNodes].reverse()) left.push(child);
    }
  }
  return out;
}

function find(root: T.ParentNode, test: (el: T.Element) => boolean): T.Element | null {
  const left = [...root.childNodes].reverse();
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if (!("tagName" in next)) continue;
    if (test(next)) return next;
    for (const child of [...contentOf(next).childNodes].reverse()) left.push(child);
  }
  return null;
}

function hasClass(el: T.Element, name: string): boolean {
  const cls = el.attrs.find((a) => a.name === "class")?.value ?? "";
  return cls.split(/\s+/).includes(name);
}

function textOf(root: T.ParentNode): string {
  return collect(root).join("").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}

export function readerText(html: string): string {
  const doc = parse(html);
  const content = find(doc, (el) => hasClass(el, "pa-content")) ?? find(doc, (el) => el.tagName === "body") ?? doc;
  return textOf(content);
}

export function archiveText(html: string): string {
  const doc = parse(html);
  return textOf(find(doc, (el) => el.tagName === "body") ?? doc);
}
