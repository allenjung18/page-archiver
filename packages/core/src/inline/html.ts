import { utf8 } from "../bytes.ts";
import {
  allElements,
  appendChild,
  cloneElement,
  createElement,
  detach,
  getAttr,
  isElement,
  parseFragment,
  removeAttr,
  replaceWith,
  setAttr,
  setStyleText,
  SVG_NAMESPACE,
  textOf,
  tokens,
  type Document,
  type Element,
  type ParentNode,
} from "../dom.ts";
import { sanitizeDocument } from "../sanitize.ts";
import { dataCssText, decodeCss, hasCssRefs, imageSetStrings, inlineCss, inlineCustomPropertyStrings, inlineUrls, resolveCssUrl, sheetLabel, UNFETCHED_URL, urlTokens, type CssContext } from "./css.ts";
import { effectiveMime, normalizeMime, toDataUri, toListDataUri } from "./datauri.ts";

export interface HtmlContext extends CssContext {
  baseUrl: string;
  pageUrl?: string | undefined;
}

function fetchable(value: string | null, base: string): string | null {
  if (!value || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), base);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function absoluteLink(value: string, base: string): string {
  const v = value.trim();
  if (!v || v.startsWith("#") || /^javascript:/i.test(v)) return value;
  try {
    return new URL(v, base).href;
  } catch {
    return value;
  }
}

export const UNFETCHED_ATTRIBUTE_PREFIX = "data-page-archiver-unfetched-";

function setUnfetchedAside(el: Element, name: string, url: string): void {
  removeAttr(el, name);
  setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, url);
}

async function inlineAttr(el: Element, name: string, ctx: HtmlContext, dropOnFailure = false): Promise<void> {
  const url = fetchable(getAttr(el, name), ctx.baseUrl);
  if (!url) return;
  const res = await ctx.get(url);
  if (res) setAttr(el, name, toDataUri(res.bytes, res.mime));
  else if (dropOnFailure) detach(el);
  else setUnfetchedAside(el, name, url);
}

async function inlineStylesheetLink(link: Element, ctx: HtmlContext): Promise<void> {
  const rel = tokens(link, "rel");
  const raw = getAttr(link, "href");
  const data = raw === null ? null : dataCssText(raw, ctx.quirks);
  const href = data !== null ? raw!.trim() : fetchable(raw, ctx.baseUrl);
  if (!href) return;
  if (rel.includes("alternate")) {
    ctx.warn(`${sheetLabel(href)}: alternate stylesheet dropped`);
    detach(link);
    return;
  }
  let text = data;
  if (text === null) {
    const res = await ctx.get(href);
    if (!res) {
      setUnfetchedAside(link, "href", href);
      return;
    }
    text = decodeCss(res.bytes);
  }
  const style = createElement("style");
  for (const name of ["media", "title"]) {
    const v = getAttr(link, name);
    if (v !== null) setAttr(style, name, v);
  }
  setStyleText(style, await inlineCss(text, href, ctx));
  replaceWith(link, style);
}

export const ICON_RELS = ["icon", "apple-touch-icon", "apple-touch-icon-precomposed"] as const;

export const MEDIA_SRC_ATTRIBUTE = "data-page-archiver-src";

export const POSTER_FRAME_ATTRIBUTE = "data-page-archiver-poster";

export const VIDEO_RATIO_ATTRIBUTE = "data-page-archiver-ratio";

function setMediaAside(el: Element, base: string): string | null {
  const src = getAttr(el, "src");
  if (src === null) return null;
  removeAttr(el, "src");
  const v = src.trim();
  if (!v) return null;
  if (/^data:/i.test(v)) {
    setAttr(el, "src", src);
    return null;
  }
  const url = absoluteLink(v, base);
  setAttr(el, MEDIA_SRC_ATTRIBUTE, url);
  return url;
}

function freezeMedia(el: Element, ctx: HtmlContext): void {
  const moved: string[] = [];
  const own = setMediaAside(el, ctx.baseUrl);
  if (own) moved.push(own);
  for (const child of el.childNodes) {
    if (!isElement(child) || (child.tagName !== "source" && child.tagName !== "track")) continue;
    const url = setMediaAside(child, ctx.baseUrl);
    if (url && child.tagName === "source") moved.push(url);
  }
  const frame = getAttr(el, POSTER_FRAME_ATTRIBUTE);
  removeAttr(el, POSTER_FRAME_ATTRIBUTE);
  const ratio = getAttr(el, VIDEO_RATIO_ATTRIBUTE);
  removeAttr(el, VIDEO_RATIO_ATTRIBUTE);
  if (el.tagName === "video" && frame !== null && /^data:image\/(png|jpeg|webp);base64,/i.test(frame)) {
    setAttr(el, "poster", frame);
    if (ratio !== null && /^[1-9]\d{0,5} \/ [1-9]\d{0,5}$/.test(ratio)) {
      const style = (getAttr(el, "style") ?? "").trim();
      setAttr(el, "style", `${style}${style && !style.endsWith(";") ? ";" : ""}${style ? " " : ""}aspect-ratio: ${ratio}`);
    }
  }
  if (moved.length) {
    const keeps = el.tagName === "video" ? (getAttr(el, "poster") ? "the poster frame is kept" : "it has no poster frame") : "nothing of it is kept";
    ctx.warn(`${el.tagName} ${moved[0]}: media not archived; ${keeps}`);
  }
}

const LINK_ATTRIBUTES: Record<string, string[]> = {
  a: ["href"],
  area: ["href"],
  form: ["action"],
  button: ["formaction"],
  input: ["formaction"],
  blockquote: ["cite"],
  q: ["cite"],
  del: ["cite"],
  ins: ["cite"],
};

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
  const res = await ctx.get(url);
  if (!res) return setAside(null);
  const mime = effectiveMime(res.mime, res.bytes);
  if (!mime.startsWith("image/")) return setAside(`${mime} is not an image`);
  const img = createElement("img");
  img.attrs = el.attrs.filter((a) => !EMBEDDED_ONLY_ATTRIBUTES.includes(a.name)).map((a) => ({ ...a }));
  setAttr(img, "src", toDataUri(res.bytes, res.mime));
  replaceWith(el, img);
}

export const SPRITES_ATTRIBUTE = "data-page-archiver-sprites";

export const SPRITE_ID_PREFIX = "page-archiver-sprite-";

const spriteId = (n: number, id: string) => `${SPRITE_ID_PREFIX}${n}-${id}`;

interface Sprite {
  n: number;
  byId: Map<string, Element> | null;
  mime: string;
}

interface SpriteState {
  page: string;
  sheets: Map<string, Promise<Sprite | null>>;
  scopes: Map<ParentNode, { defs: Element; copied: Set<string> }>;
}

const SPRITE_MIMES = ["image/svg+xml", "text/xml", "application/xml", "application/xhtml+xml"];

function loadSprite(url: string, ctx: HtmlContext, state: SpriteState): Promise<Sprite | null> {
  let sheet = state.sheets.get(url);
  if (!sheet) {
    const n = state.sheets.size;
    sheet = ctx.get(url).then((res) => {
      if (!res) return null;
      const mime = effectiveMime(res.mime, res.bytes);
      if (!SPRITE_MIMES.includes(mime)) return { n, byId: null, mime };
      const tree = parseFragment(utf8(res.bytes).replace(/^\uFEFF/, ""));
      sanitizeDocument(tree);
      const byId = new Map<string, Element>();
      for (const e of allElements(tree)) {
        const id = getAttr(e, "id");
        if (id !== null && !byId.has(id)) byId.set(id, e);
      }
      return { n, byId, mime };
    });
    state.sheets.set(url, sheet);
  }
  return sheet;
}

function treeOf(el: Element): ParentNode {
  let node: ParentNode = el;
  for (let up = (node as { parentNode?: ParentNode | null }).parentNode; up; up = (up as { parentNode?: ParentNode | null }).parentNode) node = up;
  return node;
}

function spriteScope(tree: ParentNode, state: SpriteState): { defs: Element; copied: Set<string> } {
  let scope = state.scopes.get(tree);
  if (scope) return scope;
  const svg = createElement(
    "svg",
    { [SPRITES_ATTRIBUTE]: "", "aria-hidden": "true", width: "0", height: "0", style: "position: absolute; width: 0; height: 0; overflow: hidden" },
    SVG_NAMESPACE,
  );
  const defs = createElement("defs", {}, SVG_NAMESPACE);
  appendChild(svg, defs);
  const html = tree.childNodes.find((n): n is Element => isElement(n) && n.tagName === "html");
  const body = html?.childNodes.find((n): n is Element => isElement(n) && n.tagName === "body");
  appendChild(body ?? html ?? tree, svg);
  scope = { defs, copied: new Set() };
  state.scopes.set(tree, scope);
  return scope;
}

function renameUrlIdRefs(value: string, rename: (id: string) => string): string {
  let out = "";
  let last = 0;
  for (const r of urlTokens(value)) {
    const raw = r.raw.trim();
    if (raw.length < 2 || !raw.startsWith("#")) continue;
    out += value.slice(last, r.index) + localRef(rename(raw.slice(1)));
    last = r.index + r.length;
  }
  return out + value.slice(last);
}

function fragmentId(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function copyFromSprite(sprite: Sprite & { byId: Map<string, Element> }, id: string, scope: { defs: Element; copied: Set<string> }): Element[] {
  const copies: Element[] = [];
  const queue = [id];
  while (queue.length) {
    const want = queue.shift()!;
    const source = sprite.byId.get(want);
    if (!source || scope.copied.has(`${sprite.n}#${want}`)) continue;
    const copy = cloneElement(source);
    for (const e of [copy, ...allElements(copy)]) {
      for (const a of e.attrs) {
        if (a.name === "id") {
          scope.copied.add(`${sprite.n}#${a.value}`);
          a.value = spriteId(sprite.n, a.value);
        } else if (a.name === "href" && a.value.trim().startsWith("#")) {
          const ref = fragmentId(a.value.trim().slice(1));
          queue.push(ref);
          a.value = `#${spriteId(sprite.n, ref)}`;
        } else if (hasCssRefs(a.value)) {
          a.value = renameUrlIdRefs(a.value, (ref) => {
            queue.push(ref);
            return spriteId(sprite.n, ref);
          });
        }
      }
      if (animatedKind(e)?.kind === "href") {
        for (const a of e.attrs) {
          if (!(ANIMATION_VALUE_ATTRIBUTES as readonly string[]).includes(a.name)) continue;
          a.value = a.value
            .split(";")
            .map((item) => {
              const v = item.trim();
              if (v.length < 2 || !v.startsWith("#")) return item;
              const ref = fragmentId(v.slice(1));
              queue.push(ref);
              return `#${spriteId(sprite.n, ref)}`;
            })
            .join(";");
        }
      }
      if (e.tagName === "style") {
        setStyleText(
          e,
          renameUrlIdRefs(textOf(e), (ref) => {
            queue.push(ref);
            return spriteId(sprite.n, ref);
          }),
        );
      }
    }
    scope.copied.add(`${sprite.n}#${want}`);
    appendChild(scope.defs, copy);
    copies.push(copy);
  }
  return copies;
}

function svgHref(el: Element): string | null {
  return (el.attrs.find((a) => a.name === "href" && !a.namespace) ?? el.attrs.find((a) => a.name === "href"))?.value ?? null;
}

async function inlineSvgImage(el: Element, ctx: HtmlContext): Promise<void> {
  const raw = svgHref(el);
  if (raw === null || raw.trim().startsWith("#")) return;
  const url = fetchable(raw, ctx.baseUrl);
  if (!url) return;
  const res = await ctx.get(url);
  if (!res) return setUnfetchedAside(el, "href", url);
  const uri = toDataUri(res.bytes, res.mime);
  for (const a of el.attrs) if (a.name === "href") a.value = uri;
}

async function inlineUse(el: Element, ctx: HtmlContext, state: SpriteState): Promise<void> {
  const raw = svgHref(el);
  if (raw === null || raw.trim().startsWith("#")) return;
  const url = fetchable(raw, ctx.baseUrl);
  if (!url) return;
  const copy = await spriteCopy(url, el, ctx, state, false);
  if ("why" in copy) {
    if (copy.why) ctx.warn(`use ${url}: ${copy.why}; set aside`);
    return setUnfetchedAside(el, "href", url);
  }
  for (const a of el.attrs) if (a.name === "href") a.value = `#${copy.id}`;
}

async function spriteCopy(url: string, el: Element, ctx: HtmlContext, state: SpriteState, page: boolean): Promise<{ id: string } | { why: string | null }> {
  const parts = new URL(url);
  const id = fragmentId(parts.hash.slice(1));
  parts.hash = "";
  const sheetUrl = parts.href;
  if (!id) return { why: "names no element of the file" };
  if (page && sheetUrl === state.page) return { id };
  const sprite = await loadSprite(sheetUrl, ctx, state);
  if (!sprite) return { why: null };
  if (!sprite.byId) return { why: `${sprite.mime} is not an SVG file` };
  if (!sprite.byId.has(id)) return { why: `the file has no element with id "${id}"` };
  const copies = copyFromSprite({ ...sprite, byId: sprite.byId }, id, spriteScope(treeOf(el), state));
  await inlineElements(
    copies.flatMap((c) => [c, ...allElements(c)]),
    { ...ctx, baseUrl: sheetUrl },
    state,
  );
  return { id: spriteId(sprite.n, id) };
}

export const SVG_REF_ATTRIBUTES = ["filter", "mask", "clip-path", "marker-start", "marker-mid", "marker-end", "fill", "stroke"] as const;

function localRef(id: string): string {
  return /^[\w-]+$/.test(id) ? `url(#${id})` : `url("#${id.replace(/["\\\n]/g, (c) => (c === "\n" ? "\\a " : `\\${c}`))}")`;
}

async function inlineSvgRef(el: Element, name: string, value: string, ctx: HtmlContext, state: SpriteState): Promise<void> {
  const { out, aside } = await svgRefValue(el, name, value, ctx, state);
  if (aside.length) setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, aside.join(" "));
  setAttr(el, name, out);
}

async function svgRefValue(
  el: Element,
  name: string,
  value: string,
  ctx: HtmlContext,
  state: SpriteState,
  dataUri: (bytes: Uint8Array, mime: string) => string = toDataUri,
): Promise<{ out: string; aside: string[] }> {
  const images = name === "mask" ? imageSetStrings(value) : [];
  const refs = [...urlTokens(value).map((r) => ({ ...r, image: false })), ...images.map((r) => ({ ...r, image: true }))].sort((a, b) => a.index - b.index);
  const replacements = await Promise.all(
    refs.map(async (r): Promise<{ text: string; aside?: string; failed?: boolean }> => {
      const written = value.slice(r.index, r.index + r.length);
      const url = resolveCssUrl(r.raw, ctx.baseUrl);
      if (!url) return { text: written };
      if (r.image) {
        const res = await ctx.get(url);
        return res ? { text: `url("${dataUri(res.bytes, res.mime)}")` } : { text: UNFETCHED_URL, aside: url };
      }
      const copy = await spriteCopy(url, el, ctx, state, true);
      if ("id" in copy) return { text: localRef(copy.id) };
      if (copy.why) ctx.warn(`${name} ${url}: ${copy.why}; set aside`);
      return { text: "", aside: url, failed: true };
    }),
  );
  let out = "";
  let last = 0;
  refs.forEach((r, i) => {
    out += value.slice(last, r.index) + replacements[i]!.text;
    last = r.index + r.length;
  });
  out += value.slice(last);
  if (replacements.some((r) => r.failed)) out = (name === "fill" || name === "stroke") && out.trim() ? out.trim() : "none";
  return { out, aside: replacements.flatMap((r) => (r.aside ? [r.aside] : [])) };
}

export const SVG_IMAGE_ATTRIBUTES = ["cursor"] as const;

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

export const ANIMATION_ELEMENTS = ["set", "animate"] as const;

export const ANIMATION_VALUE_ATTRIBUTES = ["to", "from", "values", "by"] as const;

export const UNFETCHED_HREF = "data:,";

function animatedKind(el: Element): { name: string; kind: "href" | "ref" | "image" } | null {
  if (el.namespaceURI !== SVG_NAMESPACE || !(ANIMATION_ELEMENTS as readonly string[]).includes(el.tagName)) return null;
  const name = (el.attrs.find((a) => a.name.toLowerCase() === "attributename")?.value ?? "").trim();
  if (/^(?:[^:\s]+:)?href$/i.test(name)) return { name, kind: "href" };
  const css = name.toLowerCase();
  if ((SVG_REF_ATTRIBUTES as readonly string[]).includes(css)) return { name: css, kind: "ref" };
  if ((SVG_IMAGE_ATTRIBUTES as readonly string[]).includes(css)) return { name: css, kind: "image" };
  return null;
}

function animationTarget(el: Element): Element | null {
  const href = svgHref(el);
  if (href === null || href === "") {
    const parent = el.parentNode;
    return parent && isElement(parent) ? parent : null;
  }
  const v = href.trim();
  if (!v.startsWith("#")) return null;
  const id = fragmentId(v.slice(1));
  return allElements(treeOf(el)).find((e) => getAttr(e, "id") === id) ?? null;
}

async function animatedValue(
  el: Element,
  target: Element | null,
  attr: { name: string; kind: "href" | "ref" | "image" },
  item: string,
  list: boolean,
  ctx: HtmlContext,
  state: SpriteState,
  aside: string[],
): Promise<string> {
  const dataUri = list ? toListDataUri : toDataUri;
  if (attr.kind === "ref") {
    if (!hasCssRefs(item)) return item;
    const r = await svgRefValue(el, attr.name, item, ctx, state, dataUri);
    aside.push(...r.aside);
    return r.out;
  }
  if (attr.kind === "image") {
    const found: Array<{ index: number; url: string }> = [];
    const out = await inlineUrls(
      item,
      ctx.baseUrl,
      ctx,
      (url, index) => {
        found.push({ index, url });
        return UNFETCHED_URL;
      },
      dataUri,
    );
    aside.push(...found.sort((a, b) => a.index - b.index).map((f) => f.url));
    return out;
  }
  if (item.trim().startsWith("#")) return item;
  const url = fetchable(item, ctx.baseUrl);
  if (!url) return item;
  const tag = target?.tagName;
  if (tag === "a") return absoluteLink(item, ctx.baseUrl);
  const setAside = (why: string | null) => {
    if (why) ctx.warn(`${el.tagName} ${attr.name} ${url}: ${why}; set aside`);
    aside.push(url);
    return UNFETCHED_HREF;
  };
  if (tag === "image" || tag === "feImage") {
    const res = await ctx.get(url);
    return res ? dataUri(res.bytes, res.mime) : setAside(null);
  }
  if (tag === "use") {
    const copy = await spriteCopy(url, el, ctx, state, false);
    return "id" in copy ? `#${copy.id}` : setAside(copy.why);
  }
  return setAside(target ? `a <${target.tagName}> href is not archived` : "animates no element of the page");
}

async function inlineAnimation(el: Element, ctx: HtmlContext, state: SpriteState): Promise<void> {
  const attr = animatedKind(el);
  if (!attr) return;
  const target = attr.kind === "href" ? animationTarget(el) : null;
  await Promise.all(
    ANIMATION_VALUE_ATTRIBUTES.map(async (name) => {
      const v = getAttr(el, name);
      if (v === null) return;
      const list = name === "values";
      const items = list ? v.split(";") : [v];
      const asides = items.map((): string[] => []);
      const out = await Promise.all(items.map((item, i) => animatedValue(el, target, attr, item, list, ctx, state, asides[i]!)));
      setAttr(el, name, out.join(";"));
      const aside = asides.flat();
      if (aside.length) setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, aside.join(" "));
    }),
  );
}

export async function inlineDocument(doc: Document, ctx: HtmlContext): Promise<void> {
  const page = new URL(ctx.pageUrl ?? ctx.baseUrl, ctx.baseUrl);
  page.hash = "";
  ctx = { ...ctx, quirks: doc.mode === "quirks" };
  await inlineElements(allElements(doc), ctx, { page: page.href, sheets: new Map(), scopes: new Map() });
}

async function inlineElements(elements: readonly Element[], ctx: HtmlContext, sprites: SpriteState): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const el of elements) {
    const own = jobs.length;
    const tag = el.tagName;
    if (tag === "video" || tag === "audio") freezeMedia(el, ctx);
    for (const name of LINK_ATTRIBUTES[tag] ?? []) {
      const v = getAttr(el, name);
      if (v !== null) setAttr(el, name, absoluteLink(v, ctx.baseUrl));
    }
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
    switch (tag) {
      case "link": {
        const rel = tokens(el, "rel");
        if (rel.includes("stylesheet")) jobs.push(inlineStylesheetLink(el, ctx));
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
        removeAttr(el, "srcset");
        removeAttr(el, "sizes");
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
