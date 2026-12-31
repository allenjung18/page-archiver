import type { AtRule } from "postcss";
import type { FontFaceInfo } from "@page-archiver/serializer";
import { functionAt, identAt, skipSpaceAndComments, stringAt, unescapeCss, urlAt } from "./css-scan.ts";

export type { FontFaceInfo };

export interface FontFilter {
  decide(rule: AtRule): "keep" | "drop";
  dropped: number;
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return t;
}

export function normalizeFamily(s: string): string {
  return unquote(s).replace(/\s+/g, " ").toLowerCase();
}

const WEIGHT_KEYWORDS: Record<string, string> = { normal: "400", bold: "700" };

export function normalizeWeight(s: string | undefined): string {
  const parts = (s ?? "normal").trim().toLowerCase().split(/\s+/).map((p) => WEIGHT_KEYWORDS[p] ?? String(Number(p)));
  if (parts.length === 2 && parts[0] === parts[1]) parts.pop();
  return parts.join(" ");
}

export function normalizeStyle(s: string | undefined): string {
  const v = (s ?? "normal").trim().toLowerCase().replace(/\s+/g, " ");
  return v === "oblique 14deg" ? "oblique" : v;
}

const STRETCH_KEYWORDS: Record<string, string> = {
  "ultra-condensed": "50%",
  "extra-condensed": "62.5%",
  condensed: "75%",
  "semi-condensed": "87.5%",
  normal: "100%",
  "semi-expanded": "112.5%",
  expanded: "125%",
  "extra-expanded": "150%",
  "ultra-expanded": "200%",
};

export function normalizeStretch(s: string | undefined): string {
  const parts = (s ?? "normal").trim().toLowerCase().split(/\s+/).map((p) => STRETCH_KEYWORDS[p] ?? p);
  if (parts.length === 2 && parts[0] === parts[1]) parts.pop();
  return parts.join(" ");
}

export function normalizeUnicodeRange(s: string | undefined): string {
  const ranges: Array<[number, number]> = [];
  for (const raw of (s ?? "U+0-10FFFF").split(",")) {
    const m = /^u\+([0-9a-f?]{1,6})(?:-([0-9a-f]{1,6}))?$/i.exec(raw.trim());
    if (!m) continue;
    const a = m[1]!;
    if (a.includes("?")) ranges.push([parseInt(a.replace(/\?/g, "0"), 16), parseInt(a.replace(/\?/g, "f"), 16)]);
    else ranges.push([parseInt(a, 16), parseInt(m[2] ?? a, 16)]);
  }
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged.map(([x, y]) => `${x}-${y}`).join(",");
}

export function faceKey(d: { family: string; weight?: string | undefined; style?: string | undefined; stretch?: string | undefined; unicodeRange?: string | undefined }): string {
  return [normalizeFamily(d.family), normalizeWeight(d.weight), normalizeStyle(d.style), normalizeStretch(d.stretch), normalizeUnicodeRange(d.unicodeRange)].join("|");
}

function descriptor(rule: AtRule, name: string): string | undefined {
  let value: string | undefined;
  rule.each((node) => {
    if (node.type === "decl" && node.prop.toLowerCase() === name) value = node.value;
  });
  return value;
}

export function createFontFilter(faces: readonly FontFaceInfo[] | undefined): FontFilter | undefined {
  if (!faces) return undefined;
  const status = new Map<string, boolean>();
  for (const f of faces) {
    const key = faceKey(f);
    status.set(key, (status.get(key) ?? false) || (f.status !== "unloaded" && f.status !== "error"));
  }
  const filter: FontFilter = {
    dropped: 0,
    decide(rule) {
      const family = descriptor(rule, "font-family");
      if (!family) return "keep";
      const key = faceKey({
        family,
        weight: descriptor(rule, "font-weight"),
        style: descriptor(rule, "font-style"),
        stretch: descriptor(rule, "font-stretch"),
        unicodeRange: descriptor(rule, "unicode-range"),
      });
      const loaded = status.get(key);
      if (loaded === false) {
        filter.dropped++;
        return "drop";
      }
      return "keep";
    },
  };
  return filter;
}

export function splitSrc(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter(Boolean);
}

const FONT_STARTS = ["wOF2", "wOFF", "OTTO", "true", "ttcf", "\0\x01\0\0"];

export function isFontFile(bytes: Uint8Array): boolean {
  return FONT_STARTS.includes(String.fromCharCode(...bytes.subarray(0, 4)));
}

type Known = (word: string, quoted: boolean) => boolean;

const KNOWN_TECHS = new Set(["features-opentype", "features-aat", "color-colrv0", "color-colrv1", "color-sbix", "color-cbdt", "variations", "palettes"]);

const isKnownFormat: Known = (word, quoted) => /^(?:woff2?|truetype|opentype|collection)$/.test(word) || (quoted && /^(?:woff2?|truetype|opentype)-variations$/.test(word));
const isKnownTech: Known = (word, quoted) => !quoted && KNOWN_TECHS.has(word);

function wordAt(text: string, i: number): { word: string; quoted: boolean; end: number } {
  if (text[i] === '"' || text[i] === "'") {
    const string = stringAt(text, i);
    return { word: unescapeCss(string.raw).toLowerCase(), quoted: true, end: string.end };
  }
  const ident = identAt(text, i);
  return { word: ident.name.toLowerCase(), quoted: false, end: ident.end };
}

function afterKnown(name: "format" | "tech", known: Known, text: string, from: number): number | null {
  const start = skipSpaceAndComments(text, from);
  const fn = functionAt(text, start);
  if (fn?.name !== name) return start;
  let i = fn.open;
  do {
    const { word, quoted, end } = wordAt(text, skipSpaceAndComments(text, i + 1));
    if (!known(word, quoted)) return null;
    i = skipSpaceAndComments(text, end);
  } while (name === "tech" && text[i] === ",");
  return text[i] === ")" ? skipSpaceAndComments(text, i + 1) : null;
}

function chromiumTries(entry: string): boolean {
  const afterFormat = afterKnown("format", isKnownFormat, entry, urlAt(entry, 0)!.length);
  return afterFormat !== null && afterKnown("tech", isKnownTech, entry, afterFormat) === entry.length;
}

export interface FontSrcCheck {
  isUrl(entry: string): boolean;
  fetched(entry: string): boolean;
  isFont(entry: string): Promise<boolean>;
}

export async function pruneFontSrc(value: string, check: FontSrcCheck): Promise<string> {
  const entries = splitSrc(value);
  const fetched = entries.filter((e) => check.isUrl(e) && check.fetched(e));
  const tried = fetched.filter(chromiumTries);
  let chosen = tried[0] ?? fetched[0];
  if (!chosen) return value;
  if (tried.length > 1) {
    for (const entry of tried) {
      if (!(await check.isFont(entry))) continue;
      chosen = entry;
      break;
    }
  }
  return entries.filter((e) => !check.isUrl(e) || e === chosen).join(", ");
}
