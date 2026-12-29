import { parse } from "parse5";
import type { DefaultTreeAdapterTypes as T } from "parse5";

const SKIPPED = new Set(["head", "script", "style", "noscript", "svg", "math", "iframe", "object", "embed", "canvas"]);
export const MAX_TEXT = 2 * 1024 * 1024;

function collect(node: T.ParentNode, out: string[]): void {
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") out.push((child as T.TextNode).value);
    else if ("tagName" in child) {
      const el = child as T.Element;
      if (SKIPPED.has(el.tagName)) continue;
      collect(el.tagName === "template" ? (el as T.Template).content : el, out);
      out.push(" ");
    }
  }
}

function find(node: T.ParentNode, test: (el: T.Element) => boolean): T.Element | null {
  for (const child of node.childNodes) {
    if (!("tagName" in child)) continue;
    const el = child as T.Element;
    if (test(el)) return el;
    const hit = find(el.tagName === "template" ? (el as T.Template).content : el, test);
    if (hit) return hit;
  }
  return null;
}

function hasClass(el: T.Element, name: string): boolean {
  const cls = el.attrs.find((a) => a.name === "class")?.value ?? "";
  return cls.split(/\s+/).includes(name);
}

function textOf(root: T.ParentNode): string {
  const out: string[] = [];
  collect(root, out);
  return out.join("").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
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
