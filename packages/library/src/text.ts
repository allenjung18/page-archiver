import { html as html5, parse } from "parse5";
import type { DefaultTreeAdapterTypes as T } from "parse5";
import { endsUnspaced } from "./unspaced.ts";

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
  const readings: string[] = [];
  let into = out;
  let base = "";
  const left: Array<T.ChildNode | (() => void)> = [...root.childNodes].reverse();

  const space = () => void into.push(" ");
  const breakText = () => {
    space();
    if (into === readings) return;
    for (const reading of readings) out.push(reading);
    if (readings.length > 0) space();
    readings.length = 0;
  };
  const endReading = () => {
    into = out;
  };
  const endRuby = () => {
    if (readings.length > 0) readings.push(" ");
  };
  const startReading = () => {
    into = readings;
    if (!endsUnspaced(readings.at(-1) ?? "")) space();
  };

  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    if (typeof next === "function") next();
    else if (next.nodeName === "#text") {
      const { value } = next as T.TextNode;
      into.push(value);
      if (into === out && value.trim()) base = value.trimEnd();
    } else if ("tagName" in next && !SKIPPED.has(next.tagName)) {
      const isRubyPart = next.tagName === "rt" || next.tagName === "rp";
      if (isRubyPart && into === out && endsUnspaced(base)) {
        if (next.tagName === "rp") continue;
        startReading();
        left.push(endReading);
      } else if (breaksWords(next)) {
        const held = base;
        const separate = isRubyPart ? space : breakText;
        separate();
        left.push(() => {
          separate();
          if (isRubyPart) base = held;
        });
      } else if (next.tagName === "ruby") left.push(endRuby);
      for (const child of [...contentOf(next).childNodes].reverse()) left.push(child);
    }
  }
  breakText();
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

const TITLE_FIELD = /(?:^|[\s:._-])title(?:\s|$)/i;

const titleIn = (el: T.Element): string => {
  if (el.tagName === "title" && el.namespaceURI === html5.NS.HTML) return textOf(el);
  if (el.tagName !== "meta") return "";
  const valueOf = (name: string) => el.attrs.find((a) => a.name === name)?.value ?? "";
  const isTitle = [valueOf("property"), valueOf("name")].some((name) => TITLE_FIELD.test(name));
  return isTitle ? valueOf("content").replace(/\s+/g, " ").trim() : "";
};

export function namesPage(html: string, title: string): boolean {
  return find(parse(html), (el) => titleIn(el) === title) !== null;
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
