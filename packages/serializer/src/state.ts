import { documentValue, elementById, nodeProperty, selectAll } from "./dom.ts";
import { BUTTON_INPUT_TYPES, CHECKABLE_INPUT_TYPES, FIELD_TAGS, holdsSecretValue, isCustomTag, type Markup } from "./secret.ts";

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

const LIVE: Markup<Node, Element> = {
  attribute: (field, name) => field.getAttribute(name),
  labels: labelsOf,
  labelledBy: (field) => [field.getAttribute("aria-labelledby"), nodeProperty(field, "getAttribute").call(field, "aria-labelledby")],
  byId: elementById,
  children: (node) => Array.from(nodeProperty(node, "childNodes")),
  text: (node) => (nodeProperty(node, "nodeType") === 3 ? node.nodeValue : null),
  tag: (node) => (nodeProperty(node, "nodeType") === 1 ? (node as Element).localName : null),
};

function labelsOf(field: Element): Element[] {
  if (!isCustom(field)) return Array.from((field as HTMLInputElement).labels ?? []);
  const id = nodeProperty(field, "getAttribute").call(field, "id");
  const around = nodeProperty(field, "closest").call(field, "label");
  const root = nodeProperty(field, "getRootNode").call(field) as Document | ShadowRoot;
  return selectAll(root, "label").filter((label) => label === around || (id && label.getAttribute("for") === id));
}

function isCustom(el: Element): boolean {
  return isCustomTag(nodeProperty(el, "localName"));
}

export function hidesCustomValue(el: Element): boolean {
  return isCustom(el) && el.hasAttribute("value") && holdsSecretValue(LIVE, el, nodeProperty(el, "localName"), () => el.getAttribute("value") ?? "");
}

export function hidesValue(field: Element, value?: string): boolean {
  if (field.namespaceURI !== HTML_NAMESPACE || !FIELD_TAGS.has(field.localName)) return false;
  return holdsSecretValue(LIVE, field, field.localName, () => value ?? (field as HTMLInputElement).value);
}

export function inSecretSelect(el: Element): boolean {
  const select = el.closest("select");
  return select !== null && hidesValue(select);
}

export function freezeFormState(live: Element, clone: Element, later: (write: () => void) => void = (write) => write()): void {
  if (live.namespaceURI !== HTML_NAMESPACE) return;
  switch (live.localName) {
    case "input": {
      const input = live as HTMLInputElement;
      const type = (input.getAttribute("type") ?? "text").toLowerCase();
      if (CHECKABLE_INPUT_TYPES.has(type)) toggle(clone, "checked", input.checked);
      else if (BUTTON_INPUT_TYPES.has(type)) break;
      else if (hidesValue(input)) clone.removeAttribute("value");
      else clone.setAttribute("value", input.value);
      break;
    }
    case "textarea": {
      const hidden = hidesValue(live);
      const text = hidden ? "" : (live as HTMLTextAreaElement).value;
      later(() => (clone.textContent = text));
      if (hidden || hidesValue(live, clone.getAttribute("value") ?? "")) clone.removeAttribute("value");
      break;
    }
    case "select":
      if (hidesValue(live)) clone.removeAttribute("value");
      break;
    case "option":
      toggle(clone, "selected", !inSecretSelect(live) && (live as HTMLOptionElement).selected);
      break;
    case "details":
      toggle(clone, "open", (live as HTMLDetailsElement).open);
      break;
    default:
      if (hidesCustomValue(live)) clone.removeAttribute("value");
  }
}

function toggle(el: Element, name: string, on: boolean): void {
  if (on) el.setAttribute(name, "");
  else el.removeAttribute(name);
}

export interface ScrollPlan {
  padding: Partial<Record<"top" | "bottom" | "left" | "right", number>>;
  target: Element;
}

const MAX_TARGET_CANDIDATES = 4000;

function startsAtEnd(box: Element, style: CSSStyleDeclaration | undefined): { right: boolean; bottom: boolean } {
  const { direction = "", writingMode = "", flexDirection = "", display = "" } = style ?? {};
  const reversed = display.endsWith("flex") ? flexDirection : "";
  const inline = (direction === "rtl") !== (reversed === "row-reverse");
  const block = reversed === "column-reverse";
  const upright = !/^(vertical|sideways)/.test(writingMode);
  const right = upright ? inline : block !== writingMode.endsWith("-rl");
  const bottom = upright ? block : inline !== (writingMode === "sideways-lr");
  const { scrollLeft, scrollTop } = box;
  return { right: scrollLeft ? scrollLeft < 0 : right, bottom: scrollTop ? scrollTop < 0 : bottom };
}

export function planScroll(box: Element): ScrollPlan | null {
  if (!box.scrollTop && !box.scrollLeft) return null;
  const doc = nodeProperty(box, "ownerDocument");
  if (box === documentValue(doc, "documentElement") || box === documentValue(doc, "body")) return null;
  const view = documentValue(doc, "defaultView");
  const scrolls = (el: Element) => !!view && /(auto|scroll|hidden)/.test(view.getComputedStyle(el).overflow);
  const place = (el: Element) => nodeProperty(el, "getBoundingClientRect").call(el);
  const origin = place(box);
  const top = origin.top + nodeProperty(box, "clientTop");
  const left = origin.left + nodeProperty(box, "clientLeft");
  const end = startsAtEnd(box, view?.getComputedStyle(box));
  const bottom = end.bottom ? top + nodeProperty(box, "clientHeight") : 0;
  const right = end.right ? left + nodeProperty(box, "clientWidth") : 0;
  let best: { el: Element; dx: number; dy: number } | null = null;
  let seen = 0;
  const walk = documentValue(doc, "createTreeWalker").call(doc, box, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (++seen > MAX_TARGET_CANDIDATES) return NodeFilter.FILTER_REJECT;
      const parent = nodeProperty(node, "parentElement");
      if (parent && parent !== box && scrolls(parent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const r = place(n as Element);
    if (r.width === 0 && r.height === 0) continue;
    const dy = end.bottom ? bottom - r.bottom : r.top - top;
    const dx = end.right ? right - r.right : r.left - left;
    if (dy < 0 || dx < 0) continue;
    if (!best || dy < best.dy || (dy === best.dy && dx < best.dx)) best = { el: n as Element, dx, dy };
    if (dy === 0 && dx === 0) break;
  }
  if (!best) return null;
  return { padding: { [end.bottom ? "bottom" : "top"]: Math.round(best.dy), [end.right ? "right" : "left"]: Math.round(best.dx) }, target: best.el };
}
