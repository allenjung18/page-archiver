import { documentValue, elementById, nodeProperty, selectAll } from "./dom.ts";
const SECRET_INPUT_TYPES = new Set(["password", "file"]);
const CHECKABLE_INPUT_TYPES = new Set(["checkbox", "radio"]);
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);
const SECRET_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"]);
const SECRET_NAME = /passw|pwd|cvc|cvv|pass[\W_]*code|security[\W_]*code|card[\W_]*num/i;
const SECRET_WORD = /(?:^|[^a-z])(?:cc[\W_]*num|pins?(?![a-z])|(?:sms|mfa|email|login)*[ht]?otp(?:code|sms)*s?(?![a-z]))/i;
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const UNLABELLING = new Set(["input", "textarea", "select", "button", "script", "style"]);

function holdsSecret(input: Element, type: string): boolean {
  if (SECRET_INPUT_TYPES.has(type)) return true;
  const tokens = (input.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (tokens.some((t) => SECRET_AUTOCOMPLETE.has(t) || t.startsWith("cc-"))) return true;
  return namesSecret(input.getAttribute("name")) || namesSecret(input.getAttribute("id")) || labelTexts(input).some(namesSecret);
}

function namesSecret(name: string | null): boolean {
  const raw = name ?? "";
  if (SECRET_NAME.test(raw)) return true;
  const words = raw.replace(/([a-z])([A-Z])/g, "$1 $2");
  return SECRET_WORD.test(words) || SECRET_WORD.test(words.replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 "));
}

function labelTexts(field: Element): (string | null)[] {
  const texts = [field.getAttribute("aria-label"), field.getAttribute("placeholder")];
  for (const label of labelsOf(field)) texts.push(textOutsideFields(label));
  const lists = [field.getAttribute("aria-labelledby"), nodeProperty(field, "getAttribute").call(field, "aria-labelledby")];
  for (const list of lists) {
    const named = (list ?? "").split(/\s+/).map((id) => (id ? elementById(field, id) : null));
    texts.push(named.map((el) => (el ? textOutsideFields(el) : "")).join(" "));
  }
  return texts;
}

function labelsOf(field: Element): Element[] {
  if (!isCustom(field)) return Array.from((field as HTMLInputElement).labels ?? []);
  const id = nodeProperty(field, "getAttribute").call(field, "id");
  const around = nodeProperty(field, "closest").call(field, "label");
  const root = nodeProperty(field, "getRootNode").call(field) as Document | ShadowRoot;
  return selectAll(root, "label").filter((label) => label === around || (id && label.getAttribute("for") === id));
}

function textOutsideFields(node: Node): string {
  let text = "";
  for (const child of Array.from(nodeProperty(node, "childNodes"))) {
    const type = nodeProperty(child, "nodeType");
    if (type === 3) text += child.nodeValue;
    else if (type === 1 && !UNLABELLING.has((child as Element).localName)) text += ` ${textOutsideFields(child)} `;
  }
  return text;
}

function isCardNumber(value: string): boolean {
  const digits = value.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 === 0 ? d : d > 4 ? d * 2 - 9 : d * 2;
  }
  return sum % 10 === 0;
}

function isCustom(el: Element): boolean {
  return nodeProperty(el, "localName").includes("-");
}

export function hidesCustomValue(el: Element): boolean {
  if (!isCustom(el) || !el.hasAttribute("value")) return false;
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  return !CHECKABLE_INPUT_TYPES.has(type) && !BUTTON_INPUT_TYPES.has(type) && (holdsSecret(el, type) || isCardNumber(el.getAttribute("value") ?? ""));
}

export function hidesValue(field: Element, value?: string): boolean {
  if (field.namespaceURI !== HTML_NAMESPACE) return false;
  switch (field.localName) {
    case "input": {
      const type = (field.getAttribute("type") ?? "text").toLowerCase();
      if (CHECKABLE_INPUT_TYPES.has(type) || BUTTON_INPUT_TYPES.has(type)) return false;
      return holdsSecret(field, type) || isCardNumber(value ?? (field as HTMLInputElement).value);
    }
    case "textarea":
      return holdsSecret(field, "") || isCardNumber(value ?? (field as HTMLTextAreaElement).value);
    case "select":
      return holdsSecret(field, "");
    default:
      return false;
  }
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
