import type { AtRule, ChildNode, Root } from "postcss";
import { afterToken, identAt, isImportAt, skipSpaceAndComments, stringAt, unescapeCss, urlAt } from "./css-scan.ts";

export interface ImportParams {
  url: string;
  layer: string | null;
  supports: string | null;
  media: string;
}

export function parseImport(params: string): ImportParams | null {
  const start = skipSpaceAndComments(params, 0);
  let raw: string;
  let end: number;
  if (params[start] === '"' || params[start] === "'") {
    const s = stringAt(params, start);
    if (s.bad) return null;
    raw = s.raw;
    end = s.end;
  } else {
    const u = urlAt(params, start);
    if (!u) return null;
    raw = u.raw;
    end = start + u.length;
  }
  let rest = params.slice(skipSpaceAndComments(params, end)).trim();
  let layer: string | null = null;
  const layerMatch = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$|supports\()/i.exec(rest);
  if (layerMatch) {
    layer = layerMatch[1] ?? "";
    rest = rest.slice(layerMatch[0].length).trim();
  }
  let supports: string | null = null;
  if (/^supports\(/i.test(rest)) {
    const closed = `${rest})`;
    const end = groupEnd(closed, "supports".length);
    supports = closed.slice("supports(".length, end - 1).trim();
    rest = rest.slice(end).trim();
  }
  return { url: unescapeCss(raw), layer, supports, media: rest };
}

export function groupEnd(text: string, i: number): number {
  let depth = 0;
  for (let k = i; k < text.length; k = afterToken(text, k)) {
    if (text[k] === "(") depth++;
    else if (text[k] === ")" && --depth === 0) return k + 1;
  }
  return text.length;
}

export function atRuleName(at: AtRule): string {
  const raw = at.raws.afterName === "" && at.params.startsWith("\\") ? at.name + at.params : at.name;
  return identAt(raw, 0).name.toLowerCase();
}

export function unescapeImportName(at: AtRule): void {
  if (at.raws.afterName !== "" || !at.params.startsWith("\\")) return;
  const raw = at.name + at.params;
  if (!isImportAt(raw, 0)) return;
  at.params = raw.slice(identAt(raw, 0).end).trim();
  at.name = "import";
  at.raws.afterName = " ";
}

const BLOCKS_THAT_END_IMPORTS = new Set([
  "layer", "media", "supports", "container", "page", "font-face", "keyframes", "-webkit-keyframes", "property", "starting-style", "counter-style",
  "font-feature-values", "font-palette-values", "view-transition", "scope", "position-try", "function",
]);

const FOREIGN_PSEUDO = /::?-(?:moz|ms|o)-/i;
const FORGIVING_LIST = /:(?:is|where)\(/iy;
const LAYER_NAME = String.raw`(?!-?\d)[^\s,.]+(?:\.[^\s,.]+)*`;
const LAYER_NAMES = new RegExp(`^${LAYER_NAME}(?:\\s*,\\s*${LAYER_NAME})*$`);

function namesForeignPseudo(selector: string): boolean {
  let checked = "";
  for (let i = 0; i < selector.length; ) {
    FORGIVING_LIST.lastIndex = i;
    const list = FORGIVING_LIST.test(selector);
    const end = list ? groupEnd(selector, FORGIVING_LIST.lastIndex - 1) : afterToken(selector, i);
    const token = selector.slice(i, end);
    checked += list || /["'\\]/.test(token) ? "_" : token;
    i = end;
  }
  return FOREIGN_PSEUDO.test(checked);
}

function endsImports(node: ChildNode, imported: boolean): boolean {
  if (node.type === "decl") return true;
  if (node.type === "rule") return !namesForeignPseudo(node.selector) || !!node.raws.ownSemicolon;
  if (node.type !== "atrule") return false;
  const name = atRuleName(node);
  if (node.nodes) return BLOCKS_THAT_END_IMPORTS.has(name);
  return name === "namespace" ? !!node.params : imported && name === "layer" && LAYER_NAMES.test(node.params);
}

export function honouredImports(root: Root): Set<AtRule> {
  const honoured = new Set<AtRule>();
  for (const node of root.nodes) {
    if (node.raws.before?.includes(";")) break;
    if (node.type === "atrule" && !node.nodes && atRuleName(node) === "import") honoured.add(node);
    else if (endsImports(node, honoured.size > 0)) break;
  }
  return honoured;
}
