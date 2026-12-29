import { openShadowRoot } from "./shadow.ts";
import { hidesValue } from "./state.ts";

export const MASK_ATTRIBUTE = "data-page-archiver-masked";
const NO_SLOT = "page-archiver-no-slot";
const DATE_INPUT_TYPES = new Set(["date", "datetime-local", "month", "time", "week"]);
const SECURITY = "-webkit-text-security";
const CONTENT = "content-visibility";
const SLOT_GUARD = `@layer{::slotted([${MASK_ATTRIBUTE}]){${SECURITY}:disc!important}::slotted([${MASK_ATTRIBUTE}=blank]){${CONTENT}:hidden!important}}`;

export interface SecretMask {
  count: number;
  hidden(): boolean;
  show(): void;
}

function inputType(el: Element): string {
  return el.localName === "input" ? (el.getAttribute("type") ?? "text").toLowerCase() : "";
}

function secretFields(root: Document | ShadowRoot, found: HTMLElement[] = []): HTMLElement[] {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (hidesValue(el) && inputType(el) !== "file") found.push(el as HTMLElement);
    const inner = openShadowRoot(el);
    if (inner) secretFields(inner, found);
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
  let during: string | null = null;
  undo.push(() => {
    if (el.getAttribute("style") !== during) for (const [name, value, priority] of own) el.style.setProperty(name, value, priority);
    else if (before === null) el.removeAttribute("style");
    else el.setAttribute("style", before);
  });
  for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, "important");
  during = el.getAttribute("style");
}

function setAttribute(el: Element, name: string, value: string, undo: (() => void)[]): void {
  const before = el.getAttribute(name);
  undo.push(() => (before === null || before === value ? el.removeAttribute(name) : el.setAttribute(name, before)));
  el.setAttribute(name, value);
}

export function hideSecretFields(doc: Document = document): SecretMask {
  const view = doc.defaultView ?? window;
  const undo: (() => void)[] = [];
  const guards = new Map<ShadowRoot, Element>();
  const show = () => {
    for (const back of undo.splice(0).reverse()) back();
  };
  const guardSlots = (field: Element) => {
    if (inputType(field) === "password") return;
    const { roots, outer } = slotsOf(field);
    for (const root of roots) {
      const style = doc.createElement("style");
      style.textContent = SLOT_GUARD;
      undo.push(() => style.remove());
      root.prepend(style);
      guards.set(root, style);
    }
    setAttribute(outer, "slot", NO_SLOT, undo);
  };
  const slotsGuarded = (field: Element) => {
    if (inputType(field) === "password") return true;
    const { roots, outer } = slotsOf(field);
    return outer.getAttribute("slot") === NO_SLOT && roots.every((root) => guards.has(root) && root.firstChild === guards.get(root));
  };
  const holds = (el: HTMLElement, name: string, value: string) =>
    el.style.getPropertyValue(name) === value && el.style.getPropertyPriority(name) === "important" && view.getComputedStyle(el).getPropertyValue(name) === value;
  let count = 0;
  try {
    for (const field of secretFields(doc)) {
      const blank = drawnByPage(field);
      const box = blank ? { [CONTENT]: "hidden", "box-sizing": "border-box", width: `${field.offsetWidth}px`, height: `${field.offsetHeight}px` } : {};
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
