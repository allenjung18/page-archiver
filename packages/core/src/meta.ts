import { randomBytes } from "node:crypto";

export const META_FILE = "meta.json";

export interface PageMeta {
  id: string;
  url: string;
  canonicalUrl: string | null;
  title: string;
  byline: string | null;
  site: string | null;
  excerpt: string | null;
  lang: string | null;
  capturedAt: string;
  versionOf?: string;
  bytes: { archive: number; reader?: number; mhtml?: number; png?: number; pdf?: number };
  sha256: string;
  sourceSha256?: string;
  tags: string[];
  tool: { name: string; version: string };
  warnings: string[];
}

const ID = "^[0-9a-z]{12}$";
const SHA256 = "^[0-9a-f]{64}$";
const nullableString = { type: ["string", "null"] } as const;
const size = { type: "integer", minimum: 0 } as const;

export const META_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://page-archiver.invalid/schema/meta.json",
  title: "page-archiver capture metadata",
  type: "object",
  additionalProperties: false,
  required: ["id", "url", "canonicalUrl", "title", "byline", "site", "excerpt", "lang", "capturedAt", "bytes", "sha256", "tags", "tool", "warnings"],
  properties: {
    id: { type: "string", pattern: ID },
    url: { type: "string", pattern: "^https?://\\S+$" },
    canonicalUrl: { type: ["string", "null"], minLength: 1 },
    title: { type: "string", minLength: 1 },
    byline: nullableString,
    site: nullableString,
    excerpt: nullableString,
    lang: nullableString,
    capturedAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$" },
    versionOf: { type: "string", pattern: ID },
    bytes: {
      type: "object",
      additionalProperties: false,
      required: ["archive"],
      properties: { archive: { ...size, minimum: 1 }, reader: size, mhtml: size, png: size, pdf: size },
    },
    sha256: { type: "string", pattern: SHA256 },
    sourceSha256: { type: "string", pattern: SHA256 },
    tags: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true },
    tool: {
      type: "object",
      additionalProperties: false,
      required: ["name", "version"],
      properties: { name: { type: "string", minLength: 1 }, version: { type: "string", minLength: 1 } },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
} as const;

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function newPageId(): string {
  let id = "";
  while (id.length < 12) {
    for (const b of randomBytes(16)) {
      if (b < 252 && id.length < 12) id += ALPHABET[b % 36];
    }
  }
  return id;
}

export function normalizeTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
}

export function serializeMeta(meta: PageMeta): string {
  return JSON.stringify(meta, null, 2) + "\n";
}
