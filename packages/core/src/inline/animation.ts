import { elementsOfTree, getAttr, isElement, setAttr, type Element } from "../dom.ts";
import { hasCssRefs } from "./css-scan.ts";
import { inlineUrls, trimUrl, UNFETCHED_URL } from "./css.ts";
import { getFile } from "./file.ts";
import { fileUri, fragmentId, listFileUri, pageElementId } from "./fragment.ts";
import { absoluteLink, fetchable, UNFETCHED_ATTRIBUTE_PREFIX, type HtmlContext } from "./links.ts";
import { animatedKind, ANIMATION_VALUE_ATTRIBUTES, spriteCopy, svgHref, svgRefValue, treeOf, type SpriteState } from "./sprites.ts";

export const UNFETCHED_HREF = "data:,";

export function animationTarget(el: Element): Element | null {
  const href = svgHref(el);
  if (href === null || href === "") {
    const parent = el.parentNode;
    return parent && isElement(parent) ? parent : null;
  }
  const v = trimUrl(href);
  if (!v.startsWith("#")) return null;
  const id = fragmentId(v.slice(1));
  if (id.includes("\ufffd")) return null;
  return elementsOfTree(treeOf(el)).find((e) => getAttr(e, "id") === id) ?? null;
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
  const toUri = list ? listFileUri : fileUri;
  if (attr.kind === "ref") {
    if (!hasCssRefs(item)) return item;
    const r = await svgRefValue(el, attr.name, item, ctx, state, toUri);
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
      toUri,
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
    const own = tag === "feImage" ? pageElementId(url, ctx.page) : null;
    if (own !== null) return `#${own}`;
    const res = await getFile(url, ctx);
    return res ? toUri(res, url) : setAside(null);
  }
  if (tag === "use") {
    const copy = await spriteCopy(url, el, ctx, state);
    return "id" in copy ? `#${copy.id}` : setAside(copy.why);
  }
  return setAside(target ? `a <${target.tagName}> href is not archived` : "animates no element of the page");
}

export async function inlineAnimation(el: Element, ctx: HtmlContext, state: SpriteState): Promise<void> {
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
