import { FIELD_TAGS, holdsSecretValue, isCustomTag, type Markup } from "@page-archiver/serializer";
import { allElements, detach, elementsOfTree, getAttr, hasAttr, isElement, isHtml, parseDocument, removeAttr, serializeDocument, setAttr, setText, textOf, type ChildNode, type Element, type ParentNode } from "./dom.ts";
import { UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";
import { sanitizeDocument, sanitizeUntilStable, UnsettledHtmlError, type AlsoClean } from "./sanitize.ts";

export const SET_ASIDE_SRCDOC = `${UNFETCHED_ATTRIBUTE_PREFIX}srcdoc`;

const LABELABLE = new Set(["button", "meter", "output", "progress", "select", "textarea"]);

const isLabelable = (el: Element): boolean => isHtml(el) && (LABELABLE.has(el.tagName) || (el.tagName === "input" && getAttr(el, "type")?.toLowerCase() !== "hidden"));

interface Scope {
  ids: Map<string, Element>;
  labels: Map<Element | string, Element[]>;
}

function scopeOf(root: ParentNode): Scope {
  const scope: Scope = { ids: new Map(), labels: new Map() };
  const elements = elementsOfTree(root);
  for (const el of elements) {
    const id = getAttr(el, "id");
    if (id && !scope.ids.has(id)) scope.ids.set(id, el);
  }
  const add = (key: Element | string, label: Element) => {
    const labels = scope.labels.get(key);
    if (labels) labels.push(label);
    else scope.labels.set(key, [label]);
  };
  for (const label of elements) {
    if (label.tagName !== "label" || !isHtml(label)) continue;
    const id = getAttr(label, "for");
    if (id) add(id, label);
    const field = id === null ? elementsOfTree(label).find(isLabelable) : scope.ids.get(id);
    if (field && isLabelable(field)) add(field, label);
  }
  return scope;
}

function rootOf(el: Element): ParentNode {
  let root: ParentNode = el;
  while ("parentNode" in root && root.parentNode) root = root.parentNode;
  return root;
}

function labelAround(el: Element): Element[] {
  for (let up = el.parentNode; up && isElement(up); up = up.parentNode) if (up.tagName === "label") return [up];
  return [];
}

function parsedMarkup(root: ParentNode): Markup<ParentNode | ChildNode, Element> {
  const { ids, labels } = scopeOf(root);
  return {
    attribute: getAttr,
    labels: (field) => (isCustomTag(field.tagName) ? [...labelAround(field), ...(labels.get(getAttr(field, "id") ?? "") ?? [])] : (labels.get(field) ?? [])),
    labelledBy: (field) => [getAttr(field, "aria-labelledby")],
    byId: (_field, id) => ids.get(id) ?? null,
    children: (node) => ("childNodes" in node ? node.childNodes : []),
    text: (node) => (node.nodeName === "#text" && "value" in node ? node.value : null),
    tag: (node) => ("tagName" in node ? node.tagName : null),
    texts: new Map(),
  };
}

function secretsOf(el: Element, markup: Markup<ParentNode | ChildNode, Element>): { text: boolean } | null {
  const tag = el.tagName;
  const isField = FIELD_TAGS.has(tag) && isHtml(el);
  if (!isField && !(isCustomTag(tag) && hasAttr(el, "value"))) return null;
  const text = tag === "textarea" && holdsSecretValue(markup, el, tag, () => textOf(el));
  const value = text || holdsSecretValue(markup, el, tag, () => getAttr(el, "value") ?? "");
  return value ? { text } : null;
}

function clearSecret(el: Element, { text }: { text: boolean }): boolean {
  let held = Boolean(getAttr(el, "value")) || (text && textOf(el).trim() !== "");
  removeAttr(el, "value");
  if (text) setText(el, "");
  if (el.tagName !== "select") return held;
  const all = allElements(el);
  const inOtherLists = new Set<Element>();
  for (const child of all) {
    if (child.tagName !== "select" || inOtherLists.has(child)) continue;
    for (const below of allElements(child)) inOtherLists.add(below);
  }
  const inside = all.filter((child) => !inOtherLists.has(child));
  for (const option of inside) {
    held ||= hasAttr(option, "selected");
    removeAttr(option, "selected");
  }
  for (const list of [el, ...inside.filter((child) => child.tagName === "optgroup")]) {
    for (const node of [...list.childNodes]) {
      const shown = "value" in node ? node.value : null;
      if (isElement(node) || shown?.trim() === "") continue;
      held ||= shown !== null;
      detach(node);
    }
  }
  return held;
}

export function secretCleaner(taken: () => void = () => {}): AlsoClean {
  const judged = new Map<ParentNode, Map<Element, { text: boolean }>>();
  const judge = (root: ParentNode): Map<Element, { text: boolean }> => {
    const markup = parsedMarkup(root);
    const secrets = new Map<Element, { text: boolean }>();
    for (const el of elementsOfTree(root)) {
      const found = secretsOf(el, markup);
      if (found) secrets.set(el, found);
    }
    judged.set(root, secrets);
    return secrets;
  };
  const clean: AlsoClean = (el, scripts) => {
    const root = rootOf(el);
    const secrets = (judged.get(root) ?? judge(root)).get(el);
    if (secrets && clearSecret(el, secrets)) taken();
    const kept = getAttr(el, SET_ASIDE_SRCDOC);
    if (kept === null) return;
    const inner = parseDocument(kept);
    sanitizeDocument(inner, clean, scripts);
    setAttr(el, SET_ASIDE_SRCDOC, serializeDocument(inner));
  };
  return clean;
}

export function withoutSecretValues(srcdoc: string): string | null {
  try {
    return sanitizeUntilStable(srcdoc, secretCleaner()).html;
  } catch (err) {
    if (err instanceof UnsettledHtmlError || err instanceof RangeError) return null;
    throw err;
  }
}
