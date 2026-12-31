import { getAttr, isElement, removeAttr, setAttr, type Element } from "../dom.ts";
import { absoluteLink, type HtmlContext } from "./links.ts";

export const MEDIA_SRC_ATTRIBUTE = "data-page-archiver-src";

export const POSTER_FRAME_ATTRIBUTE = "data-page-archiver-poster";

export const VIDEO_RATIO_ATTRIBUTE = "data-page-archiver-ratio";

function setMediaAside(el: Element, base: string): string | null {
  const src = getAttr(el, "src");
  if (src === null) return null;
  removeAttr(el, "src");
  const v = src.trim();
  if (!v) return null;
  const url = absoluteLink(v, base);
  if (/^data:/i.test(url)) {
    setAttr(el, "src", url);
    return null;
  }
  setAttr(el, MEDIA_SRC_ATTRIBUTE, url);
  return url;
}

export function freezeMedia(el: Element, ctx: HtmlContext): void {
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
