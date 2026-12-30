import { selectAll } from "./dom.ts";
import { openShadowRoot } from "./shadow.ts";
import { hidesValue } from "./state.ts";

export const MASK_ATTRIBUTE = "data-page-archiver-masked";
const NO_SLOT = "page-archiver-no-slot-";
const DATE_INPUT_TYPES = new Set(["date", "datetime-local", "month", "time", "week"]);
const SECURITY = "-webkit-text-security";
const CONTENT = "content-visibility";
const STILL = "transition-property";
const LOOSE = {
  position: "absolute",
  width: "max-content",
  height: "max-content",
  "min-width": "0px",
  "min-height": "0px",
  "max-width": "none",
  "max-height": "none",
};
const SLOT_GUARD = `@layer{::slotted([${MASK_ATTRIBUTE}]){${SECURITY}:disc!important}::slotted([${MASK_ATTRIBUTE}=blank]){${CONTENT}:hidden!important;${STILL}:none!important}}`;

export interface SecretMask {
  count: number;
  hidden(): boolean;
  show(): void;
}

function inputType(el: Element): string {
  return el.localName === "input" ? (el.getAttribute("type") ?? "text").toLowerCase() : "";
}

const drawsSecret = (el: Element): boolean => hidesValue(el) && inputType(el) !== "file";

export function secretFields(root: Document | ShadowRoot, secret: (el: Element) => boolean = drawsSecret, found: HTMLElement[] = []): HTMLElement[] {
  for (const el of selectAll(root, "*")) {
    if (secret(el)) found.push(el as HTMLElement);
    const inner = openShadowRoot(el);
    if (inner) secretFields(inner, secret, found);
  }
  return found;
}

function parts(field: Element): HTMLElement[] {
  return [field, ...Array.from(field.querySelectorAll("*"))] as HTMLElement[];
}

function drawnByPage(field: Element): boolean {
  return DATE_INPUT_TYPES.has(inputType(field)) || (field.localName === "select" && field.querySelector(":not(option,optgroup,hr)") !== null);
}

function slotsOf(field: Element): { roots: ShadowRoot[]; outer: Element } {
  const roots: ShadowRoot[] = [];
  let outer = field;
  for (let slot = field.assignedSlot; slot; slot = slot.assignedSlot) {
    roots.push(slot.getRootNode() as ShadowRoot);
    outer = slot;
  }
  return { roots, outer };
}

function restyle(el: HTMLElement, styles: Record<string, string>, undo: (() => void)[]): void {
  const before = el.getAttribute("style");
  const own = Object.keys(styles).map((name) => [name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name)] as const);
  let during = before;
  undo.push(() => {
    if (el.getAttribute("style") !== during) for (const [name, value, priority] of own) el.style.setProperty(name, value, priority);
    else if (before === null) el.removeAttribute("style");
    else el.setAttribute("style", before);
  });
  for (const [name, value] of Object.entries(styles)) {
    el.style.setProperty(name, value, "important");
    during = el.getAttribute("style");
  }
}

const FRAGMENT = 11;

function own<K extends keyof Element>(el: Element, name: K): Element[K] {
  return Reflect.get(Element.prototype, name, el) as Element[K];
}

function above(el: Element): Element | null {
  const root = own(el, "parentNode");
  return own(el, "assignedSlot") ?? own(el, "parentElement") ?? (root?.nodeType === FRAGMENT ? (root as ShadowRoot).host : null);
}

function keepScroll(field: Element): () => void {
  const kept: [Element, number, number][] = [];
  for (let el: Element | null = field; el; el = above(el)) kept.push([el, own(el, "scrollLeft"), own(el, "scrollTop")]);
  return () => {
    for (const [el, left, top] of kept) {
      if (own(el, "scrollLeft") === left && own(el, "scrollTop") === top) continue;
      try {
        Reflect.apply(Element.prototype.scrollTo, el, [{ left, top, behavior: "instant" }]);
      } catch {
        continue;
      }
    }
  };
}

function emptied(field: HTMLElement, style: CSSStyleDeclaration): Record<string, string> {
  const inner = (outer: number, ...padding: string[]) => `${padding.reduce((left, side) => left - parseFloat(side), outer)}px`;
  const undo: (() => void)[] = [];
  try {
    restyle(field, { [STILL]: "none" }, undo);
    undo.push(keepScroll(field));
    restyle(field, LOOSE, undo);
    return {
      [CONTENT]: "hidden",
      [STILL]: "none",
      "contain-intrinsic-width": inner(field.clientWidth, style.paddingLeft, style.paddingRight),
      "contain-intrinsic-height": inner(field.clientHeight, style.paddingTop, style.paddingBottom),
    };
  } finally {
    undo.reverse().forEach((back) => back());
  }
}

function rulesOf(style: HTMLStyleElement): string | undefined {
  const sheet = style.sheet;
  if (!sheet || sheet.disabled || sheet.media.length > 0) return undefined;
  return Array.from(sheet.cssRules, (rule) => rule.cssText).join("");
}

function setAttribute(el: Element, name: string, value: string, undo: (() => void)[]): void {
  const before = el.getAttribute(name);
  undo.push(() => {
    if (el.getAttribute(name) !== value) return;
    if (before === null || before === value || before.startsWith(NO_SLOT)) el.removeAttribute(name);
    else el.setAttribute(name, before);
  });
  el.setAttribute(name, value);
}

export function hideSecretFields(doc: Document = document): SecretMask {
  const undo: (() => void)[] = [];
  const guards = new Map<ShadowRoot, { style: HTMLStyleElement; rules: string | undefined }>();
  const noSlot = `${NO_SLOT}${Math.random().toString(36).slice(2)}`;
  const show = () => {
    for (const back of undo.splice(0).reverse()) {
      try {
        back();
      } catch {
        continue;
      }
    }
  };
  const guardSlots = (field: Element) => {
    if (inputType(field) === "password") return;
    const { roots, outer } = slotsOf(field);
    for (const root of roots) {
      const style = doc.createElement("style");
      style.textContent = SLOT_GUARD;
      undo.push(() => style.remove());
      root.prepend(style);
      guards.set(root, { style, rules: rulesOf(style) });
    }
    if (outer.getAttribute("slot") !== noSlot) setAttribute(outer, "slot", noSlot, undo);
  };
  const guarded = (root: ShadowRoot) => {
    const guard = guards.get(root);
    return guard?.rules !== undefined && root.firstChild === guard.style && rulesOf(guard.style) === guard.rules;
  };
  const slotsGuarded = (field: Element) => {
    if (inputType(field) === "password") return true;
    const { roots, outer } = slotsOf(field);
    return outer.getAttribute("slot") === noSlot && roots.every(guarded);
  };
  const holds = (el: HTMLElement, name: string, value: string) =>
    el.style.getPropertyValue(name) === value && el.style.getPropertyPriority(name) === "important" && window.getComputedStyle(el).getPropertyValue(name) === value;
  let count = 0;
  try {
    for (const field of secretFields(doc)) {
      const blank = drawnByPage(field);
      const box = blank ? emptied(field, window.getComputedStyle(field)) : {};
      setAttribute(field, MASK_ATTRIBUTE, blank ? "blank" : "", undo);
      for (const part of parts(field)) restyle(part, { [SECURITY]: "disc", ...(part === field ? box : {}) }, undo);
      guardSlots(field);
      count++;
    }
  } catch (err) {
    show();
    throw err;
  }
  return {
    count,
    hidden: () =>
      secretFields(doc).every(
        (field) =>
          field.hasAttribute(MASK_ATTRIBUTE) && parts(field).every((part) => holds(part, SECURITY, "disc")) && (!drawnByPage(field) || holds(field, CONTENT, "hidden")) && slotsGuarded(field),
      ),
    show,
  };
}
