import { getAttr, isHtml, listedFor, setAttr, setStyleText, SVG_NAMESPACE, textOf, tokens, type Element } from "../dom.ts";
import { animationTarget, UNFETCHED_HREF } from "./animation.ts";
import { skipSpaceAndComments } from "./css-scan.ts";
import { setImportsAside, setUrlsAside } from "./css.ts";
import { ICON_RELS } from "./html.ts";
import { fetchable, setUnfetchedAside, UNFETCHED_ATTRIBUTE_PREFIX } from "./links.ts";
import { animatedKind, ANIMATION_VALUE_ATTRIBUTES, SVG_IMAGE_ATTRIBUTES, SVG_REF_ATTRIBUTES, svgHref } from "./sprites.ts";

const FROM_DISK = "file:///archive.html";

const HTML_LOADS: Record<string, readonly string[]> = {
  img: ["src"],
  input: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  source: ["src"],
  track: ["src"],
  iframe: ["src"],
  frame: ["src"],
  embed: ["src"],
  object: ["data"],
};

const SVG_LOADS: Record<string, readonly string[]> = { image: ["href"], feImage: ["href"], use: ["href"] };

const LOADED_RELS: readonly string[] = ["stylesheet", ...ICON_RELS];

const isRemote = (value: string | null): boolean => fetchable(value, FROM_DISK) !== null;

const isStylesheetLink = (el: Element): boolean => el.tagName === "link" && tokens(el, "rel").includes("stylesheet");

function loadedAttributes(el: Element): readonly string[] {
  if (el.tagName === "link") return tokens(el, "rel").some((r) => LOADED_RELS.includes(r)) ? ["href"] : [];
  if (el.tagName === "input" && (getAttr(el, "type") ?? "").toLowerCase() !== "image") return [];
  return listedFor(isHtml(el) ? HTML_LOADS : SVG_LOADS, el.tagName);
}

function setAnimationAside(el: Element): void {
  const kind = animatedKind(el)?.kind;
  if (!kind || (kind === "href" && animationTarget(el)?.tagName === "a")) return;
  for (const name of ANIMATION_VALUE_ATTRIBUTES) {
    const value = getAttr(el, name);
    if (value === null) continue;
    if (kind !== "href") {
      setAttr(el, name, setUrlsAside(value, FROM_DISK));
      continue;
    }
    const items = value.split(";");
    const remote = items.filter(isRemote);
    if (!remote.length) continue;
    setAttr(el, name, items.map((item) => (isRemote(item) ? UNFETCHED_HREF : item)).join(";"));
    setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, remote.join(" "));
  }
}

const NO_PRELOAD = "@page-archiver no-preload;";

function withoutPreload(css: string): string {
  if (css.startsWith(NO_PRELOAD)) return css;
  const first = css[skipSpaceAndComments(css, 0)];
  return (first === "@" || first === "/") && /@import\s/i.test(css) ? NO_PRELOAD + css : css;
}

export function setRemoteAside(el: Element): void {
  for (const name of [...loadedAttributes(el), "background"]) {
    const value = name === "href" ? svgHref(el) : getAttr(el, name);
    if (value !== null && (isRemote(value) || (value.trim() && isStylesheetLink(el)))) setUnfetchedAside(el, name, value);
  }
  const srcset = el.tagName === "img" || el.tagName === "source" ? getAttr(el, "srcset") : null;
  if (srcset !== null) setUnfetchedAside(el, "srcset", srcset);
  const css = el.namespaceURI === SVG_NAMESPACE ? ["style", ...SVG_REF_ATTRIBUTES, ...SVG_IMAGE_ATTRIBUTES] : ["style"];
  for (const name of css) {
    const value = getAttr(el, name);
    if (value !== null) setAttr(el, name, setUrlsAside(value, FROM_DISK));
  }
  if (el.tagName === "style") {
    const text = textOf(el);
    const clean = withoutPreload(setUrlsAside(setImportsAside(text, FROM_DISK), FROM_DISK));
    if (clean !== text) setStyleText(el, clean);
  }
  setAnimationAside(el);
}
