import { FIELD_TAGS, holdsSecretValue, isCustomTag, type Markup } from "@page-archiver/serializer";
import { allElements, detach, elementsOfTree, getAttr, hasAttr, isElement, isHtml, removeAttr, setText, textOf, type ChildNode, type Element, type ParentNode } from "./dom.ts";
import { sanitizeUntilStable, UnsettledHtmlError } from "./sanitize.ts";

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

function parsedMarkup(): Markup<ParentNode | ChildNode, Element> {
  const scopes = new Map<ParentNode, Scope>();
  const scope = (el: Element): Scope => {
    const root = rootOf(el);
    const known = scopes.get(root) ?? scopeOf(root);
    scopes.set(root, known);
    return known;
  };
  return {
    attribute: getAttr,
    labels: (field) => (isCustomTag(field.tagName) ? [...labelAround(field), ...(scope(field).labels.get(getAttr(field, "id") ?? "") ?? [])] : (scope(field).labels.get(field) ?? [])),
    labelledBy: (field) => [getAttr(field, "aria-labelledby")],
    byId: (field, id) => scope(field).ids.get(id) ?? null,
    children: (node) => ("childNodes" in node ? node.childNodes : []),
    text: (node) => (node.nodeName === "#text" && "value" in node ? node.value : null),
    tag: (node) => ("tagName" in node ? node.tagName : null),
  };
}

function clearSecret(el: Element, markup: Markup<ParentNode | ChildNode, Element>): void {
  const tag = el.tagName;
  const isField = FIELD_TAGS.has(tag) && isHtml(el);
  if (!isField && !(isCustomTag(tag) && hasAttr(el, "value"))) return;
  const values = [getAttr(el, "value") ?? "", tag === "textarea" ? textOf(el) : ""];
  if (!values.some((value) => holdsSecretValue(markup, el, tag, () => value))) return;
  removeAttr(el, "value");
  if (tag === "textarea") setText(el, "");
  if (tag !== "select") return;
  for (const option of allElements(el)) removeAttr(option, "selected");
  for (const node of [...el.childNodes]) if (!isElement(node)) detach(node);
}

export function withoutSecretValues(srcdoc: string): string | null {
  const markup = parsedMarkup();
  try {
    return sanitizeUntilStable(srcdoc, (el) => clearSecret(el, markup)).html;
  } catch (err) {
    if (err instanceof UnsettledHtmlError) return null;
    throw err;
  }
}
