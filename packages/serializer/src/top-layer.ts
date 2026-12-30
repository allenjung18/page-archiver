import { appendStyle, documentValue, nodeProperty } from "./dom.ts";

export const TOP_LAYER_ATTRIBUTE = "data-page-archiver-top-layer";

type TopLayerState = "popover" | "modal";

const FRONT = 2147483647;
const BACKDROP_STYLES = ["background-color", "background-image", "background-position", "background-size", "background-repeat", "backdrop-filter", "opacity"];
const SHEET = `@layer page-archiver-top-layer {
[${TOP_LAYER_ATTRIBUTE}=popover] { display: block }
[${TOP_LAYER_ATTRIBUTE}=modal] { display: block; position: fixed; overflow: auto; inset-block: 0; max-width: calc(100% - 6px - 2em); max-height: calc(100% - 6px - 2em) }
}`;

function matches(el: Element, selector: string): boolean {
  try {
    return nodeProperty(el, "matches").call(el, selector);
  } catch {
    return false;
  }
}

export function topLayerState(el: Element): TopLayerState | null {
  if (matches(el, "dialog:modal")) return "modal";
  return matches(el, "[popover]:popover-open") ? "popover" : null;
}

function backdropStyle(style: CSSStyleDeclaration): string | null {
  const value = (name: string) => style.getPropertyValue(name);
  const clear = /^(transparent|rgba\(0, 0, 0, 0\))?$/.test(value("background-color"));
  const paints = !clear || [value("background-image"), value("backdrop-filter")].some((v) => v && v !== "none");
  if (!paints || value("display") === "none") return null;
  return BACKDROP_STYLES.filter((name) => value(name)).map((name) => `${name}:${value(name)}`).join(";");
}

export function holdTopLayer(live: Element, clone: Element, state: TopLayerState): () => void {
  const view = documentValue(nodeProperty(live, "ownerDocument"), "defaultView");
  const position = view?.getComputedStyle(live).position ?? "fixed";
  const behind = view ? backdropStyle(view.getComputedStyle(live, "::backdrop")) : null;
  return () => {
    clone.setAttribute(TOP_LAYER_ATTRIBUTE, state);
    appendStyle(clone, `position:${position}!important;z-index:${FRONT}!important`);
    if (behind === null) return;
    const backdrop = clone.ownerDocument.createElement("page-archiver-backdrop");
    backdrop.setAttribute("style", `display:block;position:fixed;inset:0;z-index:${FRONT - 1};pointer-events:none;${behind}`);
    const slot = clone.getAttribute("slot");
    if (slot !== null) backdrop.setAttribute("slot", slot);
    clone.after(backdrop);
  };
}

export function topLayerSheet(root: Element | DocumentFragment): void {
  const style = root.ownerDocument.createElement("style");
  style.textContent = SHEET;
  const first = root.querySelector("style, link");
  if (first) first.before(style);
  else (root.querySelector("head") ?? root).append(style);
}
