import { utf8 } from "../bytes.ts";
import { allElements, appendChild, cloneElement, createElement, elementsOfTree, getAttr, isElement, setAttr, setStyleText, SVG_NAMESPACE, textOf, type Document, type Element, type ParentNode } from "../dom.ts";
import { sanitizeUntilStable, UnsettledHtmlError } from "../sanitize.ts";
import { hasCssRefs, imageSetStrings, urlTokens } from "./css-scan.ts";
import { percentDecoded, resolveCssUrl, UNFETCHED_URL } from "./css.ts";
import { effectiveMime, toDataUri } from "./datauri.ts";
import { getAnswer, getFile } from "./file.ts";
import { fetchable, setUnfetchedAside, UNFETCHED_ATTRIBUTE_PREFIX, type HtmlContext } from "./links.ts";

export const SPRITES_ATTRIBUTE = "data-page-archiver-sprites";

export const SPRITE_ID_PREFIX = "page-archiver-sprite-";

const spriteId = (n: number, id: string) => `${SPRITE_ID_PREFIX}${n}-${id}`;

interface Sprite {
  n: number;
  byId: Map<string, Element> | null;
  why: string | null;
}

export interface SpriteState {
  page: string;
  sheets: Map<string, Promise<Sprite | null>>;
  scopes: Map<ParentNode, { defs: Element; copied: Set<string> }>;
  inlineElements(elements: readonly Element[], ctx: HtmlContext, state: SpriteState): Promise<void>;
}

const SPRITE_MIMES = ["image/svg+xml", "text/xml", "application/xml", "application/xhtml+xml"];

function settledSprite(svg: string): Document | UnsettledHtmlError {
  try {
    return sanitizeUntilStable(`<!DOCTYPE html>${svg}`).doc;
  } catch (err) {
    if (err instanceof UnsettledHtmlError) return err;
    throw err;
  }
}

function loadSprite(url: string, ctx: HtmlContext, state: SpriteState): Promise<Sprite | null> {
  let sheet = state.sheets.get(url);
  if (!sheet) {
    const n = state.sheets.size;
    sheet = getAnswer(url, ctx).then((res) => {
      if (!res) return null;
      const mime = effectiveMime(res.mime, res.bytes);
      if (!SPRITE_MIMES.includes(mime)) return { n, byId: null, why: `${mime} is not an SVG file` };
      const tree = settledSprite(utf8(res.bytes).replace(/^\uFEFF/, ""));
      if (tree instanceof UnsettledHtmlError) return { n, byId: null, why: tree.message };
      const byId = new Map<string, Element>();
      for (const e of elementsOfTree(tree)) {
        const id = getAttr(e, "id");
        if (id !== null && e.namespaceURI === SVG_NAMESPACE && !byId.has(id)) byId.set(id, e);
      }
      return { n, byId, why: null };
    });
    state.sheets.set(url, sheet);
  }
  return sheet;
}

export function treeOf(el: Element): ParentNode {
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

export function fragmentId(hash: string): string {
  return hash.replace(/(?:%[\da-f]{2})+/gi, (run) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(percentDecoded(run)));
}

function copyFromSprite(sprite: Sprite & { byId: Map<string, Element> }, id: string, scope: { defs: Element; copied: Set<string> }): Element[] {
  const copies: Element[] = [];
  const queue = [id];
  while (queue.length) {
    const want = queue.shift()!;
    const source = sprite.byId.get(want);
    if (!source || scope.copied.has(`${sprite.n}#${want}`)) continue;
    const copy = cloneElement(source);
    for (const e of [copy, ...elementsOfTree(copy)]) {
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

export function svgHref(el: Element): string | null {
  return (el.attrs.find((a) => a.name === "href" && !a.namespace) ?? el.attrs.find((a) => a.name === "href"))?.value ?? null;
}

export async function inlineUse(el: Element, ctx: HtmlContext, state: SpriteState): Promise<void> {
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

export async function spriteCopy(url: string, el: Element, ctx: HtmlContext, state: SpriteState, page: boolean): Promise<{ id: string } | { why: string | null }> {
  const parts = new URL(url);
  const id = fragmentId(parts.hash.slice(1));
  parts.hash = "";
  const sheetUrl = parts.href;
  if (!id) return { why: "names no element of the file" };
  if (page && sheetUrl === state.page) return { id };
  const sprite = await loadSprite(sheetUrl, ctx, state);
  if (!sprite) return { why: null };
  if (!sprite.byId) return { why: sprite.why };
  if (!sprite.byId.has(id)) return { why: `the file has no SVG element with id "${id}"` };
  const copies = copyFromSprite({ ...sprite, byId: sprite.byId }, id, spriteScope(treeOf(el), state));
  await state.inlineElements(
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

export async function inlineSvgRef(el: Element, name: string, value: string, ctx: HtmlContext, state: SpriteState): Promise<void> {
  const { out, aside } = await svgRefValue(el, name, value, ctx, state);
  if (aside.length) setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, aside.join(" "));
  setAttr(el, name, out);
}

export async function svgRefValue(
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
        const res = await getFile(url, ctx);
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

export const ANIMATION_ELEMENTS = ["set", "animate"] as const;

export const ANIMATION_VALUE_ATTRIBUTES = ["to", "from", "values", "by"] as const;

export function animatedKind(el: Element): { name: string; kind: "href" | "ref" | "image" } | null {
  if (el.namespaceURI !== SVG_NAMESPACE || !(ANIMATION_ELEMENTS as readonly string[]).includes(el.tagName)) return null;
  const name = (el.attrs.find((a) => a.name.toLowerCase() === "attributename")?.value ?? "").trim();
  if (/^(?:[^:\s]+:)?href$/i.test(name)) return { name, kind: "href" };
  const css = name.toLowerCase();
  if ((SVG_REF_ATTRIBUTES as readonly string[]).includes(css)) return { name: css, kind: "ref" };
  if ((SVG_IMAGE_ATTRIBUTES as readonly string[]).includes(css)) return { name: css, kind: "image" };
  return null;
}
