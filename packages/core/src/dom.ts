import { defaultTreeAdapter as ta, html as html5, parse, parseFragment, Parser, serialize, type DefaultTreeAdapterMap, type Token, type DefaultTreeAdapterTypes as T } from "parse5";

export type Document = T.Document;
export type Element = T.Element;
export type ParentNode = T.ParentNode;
export type ChildNode = T.ChildNode;

export const parseDocument = (source: string): Document => parse(source);

export function parseWithin(source: string, onTag: (open: number) => void): Document {
  let open = 0;
  let moves = 0;
  const countIfNoneMoved = (read: () => void) => {
    const before = moves;
    read();
    if (moves === before) onTag(open);
  };
  class CountingParser extends Parser<DefaultTreeAdapterMap> {
    override onStartTag(token: Token.TagToken): void {
      countIfNoneMoved(() => super.onStartTag(token));
    }
    override onEndTag(token: Token.TagToken): void {
      countIfNoneMoved(() => super.onEndTag(token));
    }
  }
  const onItemPush = () => {
    moves++;
    onTag(++open);
  };
  const onItemPop = () => {
    moves++;
    open--;
  };
  return CountingParser.parse<DefaultTreeAdapterMap>(source, { treeAdapter: { ...ta, onItemPush, onItemPop } });
}

export function isDeeperThan(root: ParentNode, levels: number): boolean {
  let row: ParentNode[] = [root];
  for (let level = 0; row.length; level++) {
    if (level > levels) return true;
    row = row.flatMap((node) => ("content" in node ? [...node.childNodes, ...(node as T.Template).content.childNodes] : node.childNodes)).filter(isElement);
  }
  return false;
}
const FIRST_LINE_BREAK_DROPPED = new Set(["pre", "textarea", "listing"]);

function serializeTree(root: Document | T.DocumentFragment): string {
  const texts: T.TextNode[] = [];
  for (const el of allElements(root)) {
    if (!isHtml(el) || !FIRST_LINE_BREAK_DROPPED.has(el.tagName)) continue;
    const first = el.childNodes[0];
    if (first?.nodeName === "#text" && (first as T.TextNode).value.startsWith("\n")) texts.push(first as T.TextNode);
  }
  for (const text of texts) text.value = `\n${text.value}`;
  const html = serialize(root);
  for (const text of texts) text.value = text.value.slice(1);
  return html;
}

export function serializeDocument(doc: Document | T.DocumentFragment): string {
  const html = serializeTree(doc);
  const dt = doc.childNodes.find((n): n is T.DocumentType => n.nodeName === "#documentType");
  if (!dt || (!dt.publicId && !dt.systemId)) return html;
  const short = `<!DOCTYPE ${dt.name}>`;
  if (!html.startsWith(short)) return html;
  let full = `<!DOCTYPE ${dt.name}`;
  if (dt.publicId) full += ` PUBLIC "${dt.publicId}"`;
  if (dt.systemId) full += `${dt.publicId ? "" : " SYSTEM"} "${dt.systemId}"`;
  return full + ">" + html.slice(short.length);
}
export { parseFragment };

export function isElement(node: T.Node): node is Element {
  return "tagName" in node;
}

function elementsUnder(root: ParentNode, intoTemplates: boolean): Element[] {
  const out: Element[] = [];
  const stack: T.Node[] = [...root.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!isElement(node)) continue;
    out.push(node);
    const kids: T.Node[] = [...node.childNodes];
    if (intoTemplates && node.tagName === "template" && "content" in node) kids.push(...(node as T.Template).content.childNodes);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return out;
}

export const allElements = (root: ParentNode): Element[] => elementsUnder(root, true);

export const elementsOfTree = (root: ParentNode): Element[] => elementsUnder(root, false);

export function rewriteText(root: ParentNode, rewrite: (text: string, parent: string | null) => string, rewriteAttribute: (value: string, name: string) => string): void {
  const stack: T.Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") (node as T.TextNode).value = rewrite((node as T.TextNode).value, (node as T.TextNode).parentNode?.nodeName ?? null);
    else if (node.nodeName === "#comment") (node as T.CommentNode).data = rewrite((node as T.CommentNode).data, null);
    if (isElement(node)) for (const a of node.attrs) a.value = rewriteAttribute(a.value, a.name);
    if ("childNodes" in node) stack.push(...node.childNodes);
    if ("content" in node) stack.push((node as T.Template).content);
  }
}

export function getAttr(el: Element, name: string): string | null {
  return el.attrs.find((a) => a.name === name)?.value ?? null;
}

export function hasAttr(el: Element, name: string): boolean {
  return el.attrs.some((a) => a.name === name);
}

export function setAttr(el: Element, name: string, value: string): void {
  const a = el.attrs.find((x) => x.name === name);
  if (a) a.value = value;
  else el.attrs.push({ name, value });
}

export function removeAttr(el: Element, name: string): void {
  el.attrs = el.attrs.filter((a) => a.name !== name);
}

export function tokens(el: Element, name: string): string[] {
  return (getAttr(el, name) ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

export function listedFor(table: Readonly<Record<string, readonly string[]>>, tagName: string): readonly string[] {
  return Object.hasOwn(table, tagName) ? table[tagName]! : [];
}

export const isHtml = (el: Element): boolean => el.namespaceURI === html5.NS.HTML;

export function renameElement(el: Element, tagName: string): void {
  el.tagName = tagName;
  el.nodeName = tagName;
}

export function detach(node: ChildNode): void {
  if (node.parentNode) ta.detachNode(node);
}

export function appendChild(parent: ParentNode, child: ChildNode): void {
  ta.appendChild(parent, child);
}

export function replaceWith(node: ChildNode, replacement: ChildNode): void {
  const parent = node.parentNode;
  if (!parent) return;
  const i = parent.childNodes.indexOf(node);
  parent.childNodes[i] = replacement;
  replacement.parentNode = parent;
  node.parentNode = null;
}

export function createElement(tagName: string, attrs: Record<string, string> = {}, namespace: html5.NS = html5.NS.HTML): Element {
  return ta.createElement(
    tagName,
    namespace,
    Object.entries(attrs).map(([name, value]) => ({ name, value })),
  );
}

export const SVG_NAMESPACE = html5.NS.SVG;

function cloneChildren(from: ParentNode, to: ParentNode): void {
  for (const child of from.childNodes) {
    if (isElement(child)) ta.appendChild(to, cloneElement(child));
    else if (child.nodeName === "#text" && "value" in child) ta.insertText(to, child.value);
  }
}

export function cloneElement(el: Element): Element {
  const copy = ta.createElement(el.tagName, el.namespaceURI, el.attrs.map((a) => ({ ...a })));
  cloneChildren(el, copy);
  if ("content" in el) {
    const content = ta.createDocumentFragment();
    cloneChildren((el as T.Template).content, content);
    ta.setTemplateContent(copy as T.Template, content);
  }
  return copy;
}

export function textOf(el: Element): string {
  return el.childNodes.map((n) => ("value" in n && n.nodeName === "#text" ? n.value : "")).join("");
}

export function deepTextOf(el: Element): string {
  return el.childNodes.map((n) => (isElement(n) ? deepTextOf(n) : "value" in n ? n.value : "")).join("");
}

export function setText(el: Element, text: string): void {
  for (const n of [...el.childNodes]) detach(n);
  ta.insertText(el, text);
}

export function setStyleText(el: Element, css: string): void {
  setText(el, css.replace(/<\/(style)/gi, "<\\/$1"));
}

export function findFirst(root: ParentNode, test: (el: Element) => boolean): Element | null {
  return allElements(root).find(test) ?? null;
}
