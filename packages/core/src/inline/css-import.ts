import type { AtRule } from "postcss";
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
    let depth = 0;
    let i = "supports".length;
    for (; i < rest.length; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")" && --depth === 0) break;
    }
    supports = rest.slice("supports(".length, i).trim();
    rest = rest.slice(i + 1).trim();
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
