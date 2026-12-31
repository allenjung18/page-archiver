import { Readability } from "@mozilla/readability";
import { JSDOM, VirtualConsole } from "jsdom";
import { randomUUID } from "node:crypto";
import { html as parse5Html, type DefaultTreeAdapterTypes as T } from "parse5";
import { allElements, detach, getAttr, hasAttr, parseDocument, removeAttr, serializeDocument, setAttr, tokens, type Element } from "../dom.ts";
import { listedUrl } from "../nested-login.ts";
import { sanitizeHtml } from "../sanitize.ts";

export const READER_FILE = "reader.html";

export interface ReaderView {
  title: string;
  byline: string | null;
  siteName: string | null;
  excerpt: string | null;
  lang: string | null;
  dir: string | null;
  publishedTime: string | null;
  content: string;
  textContent: string;
}

const IMAGE_TOKEN = "page-archiver-image:";
const IMAGE_URL = /\.(jpg|jpeg|png|webp)/i;
const IMAGE_TAGS = new Set(["img", "picture", "figure", "source"]);
const TOKEN_TAGS = ["img", "source"];
const ICON_VIEWBOX_MAX = 64;

function flattenShadowRoot(template: Element): void {
  const parent = template.parentNode;
  if (!parent) return;
  const kids = (template as T.Template).content.childNodes;
  for (const k of kids) k.parentNode = parent;
  parent.childNodes.splice(parent.childNodes.indexOf(template), 1, ...kids);
}

function sizeIcon(svg: Element): void {
  if ((svg.parentNode as Element).namespaceURI === parse5Html.NS.SVG || hasAttr(svg, "width")) return;
  const [, , w = 0, h = 0] = (getAttr(svg, "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (w > 0 && h > 0 && Math.max(w, h) <= ICON_VIEWBOX_MAX) setAttr(svg, "width", `${Math.min(1, w / h)}em`);
}

function prepareForReader(html: string): { html: string; images: Map<string, string> } {
  const doc = parseDocument(html);
  const images = new Map<string, string>();
  const prefix = `${IMAGE_TOKEN}${randomUUID()}:`;
  for (const el of allElements(doc)) {
    if (el.tagName === "style" || (el.tagName === "link" && tokens(el, "rel").includes("stylesheet"))) detach(el);
    else if (el.tagName === "template") {
      if (getAttr(el, "shadowrootmode") !== null) flattenShadowRoot(el);
      else detach(el);
    } else if (el.tagName === "svg") sizeIcon(el);
    else if (IMAGE_TAGS.has(el.tagName)) {
      for (const a of [...el.attrs]) {
        if (a.name !== "src" && a.name !== "alt" && IMAGE_URL.test(a.value)) removeAttr(el, a.name);
      }
      const cls = getAttr(el, "class");
      if (cls !== null && /lazy/i.test(cls)) setAttr(el, "class", cls.split(/\s+/).filter((c) => c && !/lazy/i.test(c)).join(" "));
      const src = getAttr(el, "src");
      if (src?.startsWith("data:") && TOKEN_TAGS.includes(el.tagName)) {
        const token = `${prefix}${images.size}`;
        setAttr(el, "src", token);
        images.set(token, src);
      }
    }
  }
  return { html: serializeDocument(doc), images };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

function restoreImages(article: HTMLElement, images: ReadonlyMap<string, string>): void {
  for (const el of article.querySelectorAll("*")) {
    for (const attr of el.attributes) attr.value = images.get(attr.value) ?? attr.value;
  }
}

const clean = (s: string | null | undefined): string | null => {
  const t = s?.replace(/\s+/g, " ").trim();
  return t ? t : null;
};

export function extractReader(html: string, url: string, base = url): ReaderView | null {
  const prepared = prepareForReader(html);
  const dom = new JSDOM("", { url: base, virtualConsole: new VirtualConsole() });
  try {
    const page = new dom.window.DOMParser().parseFromString(prepared.html, "text/html");
    const article = new Readability(page, {
      serializer: (node) => {
        const root = node as HTMLElement;
        restoreImages(root, prepared.images);
        return root.innerHTML;
      },
    }).parse();
    if (!article?.content) return null;
    const title = clean(article.title) ?? clean(page.title);
    return {
      title: title ?? listedUrl(url),
      byline: clean(article.byline),
      siteName: clean(article.siteName),
      excerpt: clean(article.excerpt),
      lang: clean(article.lang),
      dir: clean(article.dir),
      publishedTime: clean(article.publishedTime),
      content: article.content,
      textContent: (article.textContent ?? "").trim(),
    };
  } finally {
    dom.window.close();
  }
}

export const READER_CSS = `
:root { color-scheme: light dark; --bg: #fbfaf7; --fg: #1d1b16; --muted: #6b6455; --rule: #e2ddd0; --link: #1f5fa8; }
@media (prefers-color-scheme: dark) { :root { --bg: #17171a; --fg: #e8e6e1; --muted: #a29d92; --rule: #33322f; --link: #8fbaf0; } }
html { background: var(--bg); color: var(--fg); }
body { margin: 0; padding: 40px 20px 80px; font: 19px/1.65 Georgia, "Times New Roman", serif; }
.pa-reader { max-width: 680px; margin: 0 auto; overflow-wrap: anywhere; }
.pa-reader header { border-bottom: 1px solid var(--rule); margin-bottom: 28px; padding-bottom: 16px; }
.pa-site, .pa-byline, .pa-source { font: 14px/1.4 system-ui, -apple-system, sans-serif; color: var(--muted); margin: 6px 0; }
.pa-reader h1 { font-size: 36px; line-height: 1.2; margin: 8px 0 12px; }
.pa-content img, .pa-content video, .pa-content svg { max-width: 100%; height: auto; }
.pa-content iframe, .pa-content embed, .pa-content object { box-sizing: border-box; max-width: 100%; }
.pa-content figure { margin: 28px 0; }
.pa-content figcaption { font-size: 15px; color: var(--muted); }
.pa-content blockquote { margin: 24px 0; padding-inline-start: 18px; border-inline-start: 3px solid var(--rule); font-style: italic; }
.pa-content pre { overflow-x: auto; font-size: 15px; }
.pa-content table { display: block; overflow-x: auto; overflow-wrap: normal; border-collapse: collapse; }
.pa-content td, .pa-content th { border: 1px solid var(--rule); padding: 4px 8px; }
a { color: var(--link); }
`.trim();

export interface ReaderPageInfo {
  url: string;
  capturedAt: Date;
}

export function renderReader(view: ReaderView, info: ReaderPageInfo): string {
  const attrs = [view.lang ? ` lang="${esc(view.lang)}"` : "", view.dir ? ` dir="${esc(view.dir)}"` : ""].join("");
  const when = info.capturedAt.toISOString();
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="page-archiver:source-url" content="${esc(info.url)}">`,
    `<meta name="page-archiver:captured-at" content="${esc(when)}">`,
    `<title>${esc(view.title)}</title>`,
    `<style>${READER_CSS}</style>`,
  ].join("\n");
  const header = [
    view.siteName ? `<p class="pa-site">${esc(view.siteName)}</p>` : "",
    `<h1>${esc(view.title)}</h1>`,
    view.byline ? `<p class="pa-byline">${esc(view.byline)}</p>` : "",
    `<p class="pa-source"><a href="${esc(info.url)}">${esc(info.url)}</a> &middot; saved <time datetime="${esc(when)}">${esc(when.slice(0, 10))}</time></p>`,
  ].filter(Boolean).join("\n");
  const page = `<!doctype html>\n<html${attrs}>\n<head>\n${head}\n</head>\n<body>\n<article class="pa-reader">\n<header>\n${header}\n</header>\n<div class="pa-content">\n${view.content}\n</div>\n</article>\n</body>\n</html>\n`;
  return sanitizeHtml(page);
}
