import { allElements, createElement, detach, getAttr, isHtml, removeAttr, replaceWith, setAttr, setStyleText, SVG_NAMESPACE, textOf, tokens, type Document, type Element } from "../dom.ts";
import { frameName } from "../frames.ts";
import { inlineAnimation } from "./animation.ts";
import { hasCssRefs } from "./css-scan.ts";
import { dataCssText, decodeCss, inlineCss, inlineCustomPropertyStrings, inlineUrls, trimUrl, UNFETCHED_URL } from "./css.ts";
import { effectiveMime, isHtmlPage, normalizeMime } from "./datauri.ts";
import { getAnswer, getFile, getSheet } from "./file.ts";
import { fileUri, pageFragment } from "./fragment.ts";
import { holdStrings } from "./held-strings.ts";
import { absoluteLink, fetchable, makeLinksAbsolute, setUnfetchedAside, UNFETCHED_ATTRIBUTE_PREFIX, type HtmlContext } from "./links.ts";
import { freezeMedia } from "./media.ts";
import { animatedKind, inlineSvgRef, inlineUse, SVG_IMAGE_ATTRIBUTES, SVG_REF_ATTRIBUTES, svgHref, type SpriteState } from "./sprites.ts";

async function inlineAttr(el: Element, name: string, ctx: HtmlContext, dropOnFailure = false): Promise<void> {
  const url = fetchable(getAttr(el, name), ctx.baseUrl);
  if (!url) return;
  const res = await getFile(url, ctx);
  if (res) setAttr(el, name, fileUri(res, url));
  else if (dropOnFailure) detach(el);
  else setUnfetchedAside(el, name, url);
}

async function inlineStylesheetLink(link: Element, ctx: HtmlContext): Promise<void> {
  const rel = tokens(link, "rel");
  const raw = getAttr(link, "href");
  const data = raw === null ? null : dataCssText(raw, ctx.quirks);
  const href = data !== null ? trimUrl(raw!) : fetchable(raw, ctx.baseUrl);
  if (!href) return;
  if (rel.includes("alternate")) {
    ctx.warn(`${frameName(href)}: alternate stylesheet dropped`);
    detach(link);
    return;
  }
  let text = data;
  if (text === null) {
    const res = await getSheet(href, ctx);
    if (!res) {
      setUnfetchedAside(link, "href", href);
      return;
    }
    text = decodeCss(res.bytes);
  }
  const style = createElement("style", {}, link.namespaceURI);
  for (const name of ["media", "title"]) {
    const v = getAttr(link, name);
    if (v !== null) setAttr(style, name, v);
  }
  setStyleText(style, await inlineCss(text, href, ctx));
  replaceWith(link, style);
}

function setForeignLinkAside(link: Element, ctx: HtmlContext): void {
  const url = fetchable(getAttr(link, "href"), ctx.baseUrl);
  if (url) setUnfetchedAside(link, "href", url);
  else removeAttr(link, "href");
}

export const ICON_RELS = ["icon", "apple-touch-icon", "apple-touch-icon-precomposed"] as const;

const EMBEDDED_ONLY_ATTRIBUTES = ["data", "src", "type", "typemustmatch", "codebase", "codetype", "classid", "archive", "declare", "standby", "form", "pluginspage", "pluginurl"];

const NOT_IMAGE_EXTENSIONS = ["pdf", "swf", "html", "htm", "xhtml", "mp4", "webm", "mov", "mp3", "ogg", "wav"];

async function inlineEmbedded(el: Element, ctx: HtmlContext): Promise<void> {
  const name = el.tagName === "object" ? "data" : "src";
  const url = fetchable(getAttr(el, name), ctx.baseUrl);
  if (!url) return;
  const type = getAttr(el, "type");
  const setAside = (why: string | null) => {
    if (why) ctx.warn(`${el.tagName} ${url}: ${why}; set aside`);
    setUnfetchedAside(el, name, url);
    if (type !== null) setUnfetchedAside(el, "type", type);
  };
  const declared = normalizeMime(type);
  if (declared && !declared.startsWith("image/")) return setAside(`${declared} is not an image`);
  const ext = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
  if (!declared && ext && NOT_IMAGE_EXTENSIONS.includes(ext)) return setAside(`a .${ext} file is not an image`);
  const res = await getAnswer(url, ctx);
  if (!res) return setAside(null);
  const mime = isHtmlPage(res.bytes) ? "text/html" : effectiveMime(res.mime, res.bytes);
  if (!mime.startsWith("image/")) return setAside(`${mime} is not an image`);
  const img = createElement("img");
  img.attrs = el.attrs.filter((a) => !EMBEDDED_ONLY_ATTRIBUTES.includes(a.name)).map((a) => ({ ...a }));
  setAttr(img, "src", fileUri(res, url));
  replaceWith(el, img);
}

async function inlineSvgImage(el: Element, ctx: HtmlContext): Promise<void> {
  const raw = svgHref(el);
  if (raw === null || raw.trim().startsWith("#")) return;
  const url = fetchable(raw, ctx.baseUrl);
  if (!url) return;
  const own = el.tagName === "feImage" ? pageFragment(url, ctx.page) : null;
  const res = own === null ? await getFile(url, ctx) : null;
  if (own === null && !res) return setUnfetchedAside(el, "href", url);
  const href = res ? fileUri(res, url) : `#${own}`;
  for (const a of el.attrs) if (a.name === "href") a.value = href;
}

async function inlineSvgImageAttr(el: Element, name: string, value: string, ctx: HtmlContext): Promise<void> {
  const aside: Array<{ index: number; url: string }> = [];
  const out = await inlineUrls(value, ctx.baseUrl, ctx, (url, index) => {
    aside.push({ index, url });
    return UNFETCHED_URL;
  });
  setAttr(el, name, out);
  if (aside.length) {
    aside.sort((a, b) => a.index - b.index);
    setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, aside.map((a) => a.url).join(" "));
  }
}

export async function inlineDocument(doc: Document, ctx: HtmlContext): Promise<void> {
  const page = new URL(ctx.pageUrl ?? ctx.baseUrl, ctx.baseUrl);
  page.hash = "";
  const held = holdStrings();
  ctx = { ...ctx, quirks: doc.mode === "quirks", page: page.href, held };
  await inlineElements(allElements(doc), ctx, { sheets: new Map(), scopes: new Map(), inlineElements });
  held.settle(doc);
}

async function inlineElements(elements: readonly Element[], ctx: HtmlContext, sprites: SpriteState): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const el of elements) {
    const own = jobs.length;
    const tag = el.tagName;
    if (tag === "video" || tag === "audio") freezeMedia(el, ctx);
    makeLinksAbsolute(el, ctx.baseUrl);
    const style = getAttr(el, "style");
    if (style !== null && (hasCssRefs(style) || style.includes("--") || style.includes("\\"))) {
      const v = hasCssRefs(style) ? inlineUrls(style, ctx.baseUrl, ctx) : Promise.resolve(style);
      jobs.push(
        v.then((u) => inlineCustomPropertyStrings(u, ctx.baseUrl, ctx, "list")).then((u) => {
          if (u !== style) setAttr(el, "style", u);
        }),
      );
    }
    if (getAttr(el, "background") !== null) jobs.push(inlineAttr(el, "background", ctx));
    if (el.namespaceURI === SVG_NAMESPACE) {
      for (const name of SVG_REF_ATTRIBUTES) {
        const v = getAttr(el, name);
        if (v !== null && hasCssRefs(v)) jobs.push(inlineSvgRef(el, name, v, ctx, sprites));
      }
      for (const name of SVG_IMAGE_ATTRIBUTES) {
        const v = getAttr(el, name);
        if (v !== null && hasCssRefs(v)) jobs.push(inlineSvgImageAttr(el, name, v, ctx));
      }
      if (animatedKind(el)) jobs.push(inlineAnimation(el, ctx, sprites));
    }
    if (tag === "img" || tag === "source") for (const name of ["srcset", "sizes"]) removeAttr(el, name);
    switch (tag) {
      case "link": {
        const rel = tokens(el, "rel");
        if (!isHtml(el)) setForeignLinkAside(el, ctx);
        else if (rel.includes("stylesheet")) jobs.push(inlineStylesheetLink(el, ctx));
        else if (rel.some((r) => (ICON_RELS as readonly string[]).includes(r))) jobs.push(inlineAttr(el, "href", ctx, true));
        else {
          const href = getAttr(el, "href");
          if (href !== null) setAttr(el, "href", absoluteLink(href, ctx.baseUrl));
        }
        break;
      }
      case "style":
        jobs.push(inlineCss(textOf(el), ctx.baseUrl, ctx).then((css) => setStyleText(el, css)));
        break;
      case "img":
        removeAttr(el, "loading");
        jobs.push(inlineAttr(el, "src", ctx));
        break;
      case "input":
        if ((getAttr(el, "type") ?? "").toLowerCase() === "image") jobs.push(inlineAttr(el, "src", ctx));
        break;
      case "video":
        jobs.push(inlineAttr(el, "poster", ctx));
        break;
      case "image":
      case "feImage":
        jobs.push(inlineSvgImage(el, ctx));
        break;
      case "object":
      case "embed": {
        if (!isHtml(el)) break;
        const before = jobs.slice(own);
        jobs.push(Promise.all(before).then(() => inlineEmbedded(el, ctx)));
        break;
      }
      case "use":
        jobs.push(inlineUse(el, ctx, sprites));
        break;
    }
  }
  await Promise.all(jobs);
}

export { absoluteLink, UNFETCHED_ATTRIBUTE_PREFIX, type HtmlContext } from "./links.ts";
export { MEDIA_SRC_ATTRIBUTE, POSTER_FRAME_ATTRIBUTE, VIDEO_RATIO_ATTRIBUTE } from "./media.ts";
export { SPRITE_ID_PREFIX, SPRITES_ATTRIBUTE } from "./sprites.ts";
