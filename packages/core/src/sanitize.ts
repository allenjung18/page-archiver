import { allElements, deepTextOf, detach, getAttr, isElement, isHtml, listedFor, parseDocument, removeAttr, renameElement, serializeDocument, setText, tokens, type Document, type Element, type ParentNode } from "./dom.ts";

export const REMOVED_ELEMENTS = ["script", "noscript", "base"] as const;

export const REMOVED_META_HTTP_EQUIV = ["content-security-policy", "content-security-policy-report-only", "refresh"] as const;

export const REMOVED_LINK_RELS = [
  "preload",
  "prefetch",
  "modulepreload",
  "preconnect",
  "dns-prefetch",
  "prerender",
  "manifest",
  "serviceworker",
  "compression-dictionary",
  "dictionary",
] as const;

export const URL_ATTRIBUTES = ["href", "src", "action", "formaction", "poster", "background", "cite", "data", "codebase", "xlink:href"] as const;

const PLAIN_TEXT_IN_HTML = ["textarea", "xmp", "iframe", "noembed", "noframes"];

const ANIMATION_VALUE_ATTRIBUTES = ["to", "from", "values", "by"] as const;

export const DOCUMENT_URL_ATTRIBUTES: Record<string, readonly string[]> = {
  iframe: ["src"],
  frame: ["src"],
  embed: ["src"],
  object: ["data"],
};

export const REMOVED_ATTRIBUTES = ["ping", "attributionsrc"] as const;

export interface SanitizeReport {
  elements: number;
  attributes: number;
}

export interface ScriptReport extends SanitizeReport {
  documents: number;
}

const noScripts = (): ScriptReport => ({ elements: 0, attributes: 0, documents: 0 });

export interface Settled {
  html: string;
  doc: Document;
  removed: SanitizeReport;
  scripts: ScriptReport;
}

export const MAX_SANITIZE_PASSES = 10;

export class UnsettledHtmlError extends Error {}

export function isScriptUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^(javascript|vbscript):/i.test(value.replace(/[\u0000- \u007f]/g, ""));
}

function attrName(a: { name: string; prefix?: string }): string {
  return a.prefix ? `${a.prefix}:${a.name}` : a.name;
}

function shouldRemoveElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if ((REMOVED_ELEMENTS as readonly string[]).includes(tag)) return true;
  if (tag === "meta") {
    const equiv = (getAttr(el, "http-equiv") ?? "").trim().toLowerCase();
    return (REMOVED_META_HTTP_EQUIV as readonly string[]).includes(equiv);
  }
  if (tag === "link") return tokens(el, "rel").some((r) => (REMOVED_LINK_RELS as readonly string[]).includes(r));
  return false;
}

function unnestForms(form: Element): void {
  for (let up = form.parentNode; up; up = "parentNode" in up ? up.parentNode : null) {
    if (isElement(up) && up.tagName === "form" && isHtml(up)) renameElement(up, "div");
  }
}

function closeToTextReaders(el: Element): void {
  if (isHtml(el)) return;
  if (el.tagName === "title") setText(el, deepTextOf(el));
  if (PLAIN_TEXT_IN_HTML.includes(el.tagName)) renameElement(el, `x-${el.tagName}`);
}

function removalOf(el: Element, name: string, value: string): keyof ScriptReport | "other" | null {
  if (name.startsWith("on")) return "attributes";
  if ((REMOVED_ATTRIBUTES as readonly string[]).includes(name)) return "other";
  if ((URL_ATTRIBUTES as readonly string[]).includes(name) && isScriptUrl(value)) return "attributes";
  // eslint-disable-next-line no-control-regex
  if (listedFor(DOCUMENT_URL_ATTRIBUTES, el.tagName.toLowerCase()).includes(name) && /^data:/i.test(value.replace(/[\u0000-\u0020\u007f]/g, ""))) return "documents";
  const animates = ["set", "animate"].includes(el.tagName);
  if (animates && (ANIMATION_VALUE_ATTRIBUTES as readonly string[]).includes(name) && /(javascript|vbscript):/i.test(value.replace(/\s/g, ""))) return "attributes";
  return null;
}

export type AlsoClean = (el: Element, scripts: ScriptReport) => void;

export function sanitizeDocument(doc: ParentNode, alsoClean?: AlsoClean, scripts = noScripts()): SanitizeReport {
  const report: SanitizeReport = { elements: 0, attributes: 0 };
  for (const el of allElements(doc)) {
    if (!el.parentNode) continue;
    if (shouldRemoveElement(el)) {
      detach(el);
      report.elements++;
      if (el.tagName.toLowerCase() === "script") scripts.elements++;
      continue;
    }
    if (el.tagName === "plaintext" && isHtml(el)) renameElement(el, "pre");
    if (el.tagName === "form" && isHtml(el)) unnestForms(el);
    closeToTextReaders(el);
    const before = el.attrs.length;
    el.attrs = el.attrs.filter((a) => {
      const removal = removalOf(el, attrName(a).toLowerCase(), a.value);
      if (removal && removal !== "other") scripts[removal]++;
      return !removal;
    });
    report.attributes += before - el.attrs.length;
    alsoClean?.(el, scripts);
    const srcdoc = getAttr(el, "srcdoc");
    if (srcdoc !== null) {
      const inner = parseDocument(srcdoc);
      const r = sanitizeDocument(inner, alsoClean, scripts);
      report.elements += r.elements;
      report.attributes += r.attributes;
      removeAttr(el, "srcdoc");
      el.attrs.push({ name: "srcdoc", value: serializeDocument(inner) });
    }
  }
  return report;
}

export function sanitizeUntilStable(html: string, alsoClean?: AlsoClean): Settled {
  const removed: SanitizeReport = { elements: 0, attributes: 0 };
  const scripts = noScripts();
  let current = html;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass++) {
    const doc = parseDocument(current);
    const { elements, attributes } = sanitizeDocument(doc, alsoClean, scripts);
    removed.elements += elements;
    removed.attributes += attributes;
    const next = serializeDocument(doc);
    if (next === current) return { html: current, doc, removed, scripts };
    current = next;
  }
  throw new UnsettledHtmlError(
    `refused: the HTML reads differently each time it is parsed (${MAX_SANITIZE_PASSES} times), so a script hidden in it could run when the saved file is opened`,
  );
}

export function sanitizeHtml(html: string): string {
  return sanitizeUntilStable(html).html;
}
