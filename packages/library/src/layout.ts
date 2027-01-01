import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ARCHIVE_FILE, captureDate, hidesLogin, listedUrl, META_FILE, pageUrl, READER_FILE, type PageMeta } from "@page-archiver/core";
import { LibraryError } from "./errors.ts";
import { isPageId, looksLikeMark } from "./mark-names.ts";
import { archiveText, namesPage, readerText } from "./text.ts";

export const DEFAULT_LIBRARY_DIR = "~/Archive/pages";
export const LIBRARY_ENV = "PA_LIBRARY";
export const DB_FILE = "library.db";

export function resolveLibraryDir(dir?: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const raw = dir || env[LIBRARY_ENV] || DEFAULT_LIBRARY_DIR;
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  return resolve(expanded);
}

export function slugify(title: string, max = 60): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = slug.length > max ? slug.slice(0, max).replace(/-[^-]*$/, "") || slug.slice(0, max) : slug;
  return cut.replace(/-+$/g, "") || "page";
}

export function captureFolder(meta: Pick<PageMeta, "id" | "title" | "capturedAt">): string {
  const at = captureDate(new Date(meta.capturedAt));
  if (!at) throw new Error(`capture ${meta.id} has no capturedAt in the years 1000 to 9999: ${meta.capturedAt}`);
  const yyyy = String(at.getUTCFullYear()).padStart(4, "0");
  const mm = String(at.getUTCMonth() + 1).padStart(2, "0");
  return `${yyyy}/${mm}/${slugify(meta.title)}-${meta.id}`;
}

export interface FolderEntry {
  dir: string;
  meta: PageMeta;
  text: string;
  hasReader: boolean;
  hasUrlAsTitle?: boolean;
}

export interface Skipped {
  dir: string;
  reason: string;
  usedBy?: string;
}

export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function sortedNames(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir)
    .filter((n) => pattern.test(n) && isDir(join(dir, n)))
    .sort();
}

export const isCaptureDir = (dir: string): boolean => /^\d{4}\/\d{2}\/[^./\\][^/\\]*$/.test(dir);

export function listCaptureFolders(root: string): string[] {
  if (!isDir(root)) return [];
  const out: string[] = [];
  for (const y of sortedNames(root, /^\d{4}$/)) {
    for (const m of sortedNames(join(root, y), /^\d{2}$/)) {
      for (const name of sortedNames(join(root, y, m), /^[^.]/)) out.push(`${y}/${m}/${name}`);
    }
  }
  return out;
}

export function isLibrary(root: string): boolean {
  if (!isDir(root)) return false;
  return (
    readdirSync(root).some((n) => /^library\.db(-journal|-wal|-shm)?$/.test(n) || looksLikeMark(n)) ||
    listCaptureFolders(root).some((dir) => existsSync(join(root, dir, META_FILE)))
  );
}

const OPTIONAL_TEXT = ["byline", "site", "excerpt", "lang", "canonicalUrl", "sha256", "versionOf"] as const;

function checkUrl(url: string): void {
  try {
    pageUrl(url);
  } catch (err) {
    throw new Error(`meta.json has a url that no save takes: ${(err as Error).message}`);
  }
}

function checkMeta(value: unknown): PageMeta {
  const m = value as Partial<PageMeta> | null;
  if (!m || typeof m !== "object") throw new Error("meta.json is not an object");
  for (const k of ["id", "url", "title", "capturedAt"] as const) {
    if (typeof m[k] !== "string" || !m[k]) throw new Error(`meta.json has no ${k}`);
  }
  if (!isPageId(m.id!)) throw new Error(`meta.json has a malformed id: ${m.id}`);
  if (!captureDate(new Date(m.capturedAt!))) throw new Error(`meta.json has a malformed capturedAt (or one outside the years 1000 to 9999): ${m.capturedAt}`);
  if (m.tags !== undefined && (!Array.isArray(m.tags) || m.tags.some((t) => typeof t !== "string"))) throw new Error("meta.json tags is not a list of strings");
  return { ...m, tags: m.tags ?? [] } as PageMeta;
}

export const RELISTED = "pa reindex lists each page under the folder that holds it";
export const notAFolder = (dir: string): string => `${dir} is not a page's folder in this library; ${RELISTED}`;

export const storedBytes = (m: PageMeta): number =>
  Object.values(m.bytes ?? {}).reduce((a: number, b) => a + (typeof b === "number" ? b : 0), 0);

function checkFields(m: PageMeta): void {
  for (const k of OPTIONAL_TEXT) {
    if (typeof (m[k] ?? "") !== "string") throw new Error(`meta.json has a ${k} that is not text`);
  }
  if (!Number.isFinite(storedBytes(m))) throw new Error("meta.json has a size that is not a number");
  checkUrl(m.url);
}

export function listedCanonical({ url, canonicalUrl }: PageMeta): string | null {
  if (!canonicalUrl || hidesLogin(canonicalUrl)) return null;
  try {
    pageUrl(new URL(canonicalUrl, url).href);
    if (URL.canParse(canonicalUrl)) pageUrl(canonicalUrl);
    return canonicalUrl;
  } catch {
    return null;
  }
}

export function pathIn(root: string, dir: string, file: string): string {
  if (!isCaptureDir(dir)) throw new LibraryError("page-misplaced", notAFolder(dir));
  return join(root, dir, file);
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("meta.json is not valid JSON");
  }
}

export function readMeta(root: string, dir: string): PageMeta {
  const metaPath = join(root, dir, META_FILE);
  if (!existsSync(metaPath)) throw new Error("no meta.json (an unfinished capture)");
  return checkMeta(parsed(readFileSync(metaPath, "utf8")));
}

export function readListableMeta(root: string, dir: string): PageMeta {
  const meta = readMeta(root, dir);
  checkFields(meta);
  return meta;
}

function wroteTitle(archivePath: string, title: string): boolean {
  try {
    return namesPage(readFileSync(archivePath, "utf8"), title);
  } catch {
    return false;
  }
}

function isUrlWithLogin(title: string, archivePath: string): boolean {
  if (!URL.canParse(title) || new URL(title).href !== title) return false;
  return listedUrl(title) !== title && !wroteTitle(archivePath, title);
}

export function readCaptureFolder(root: string, dir: string): FolderEntry {
  const abs = join(root, dir);
  const meta = readListableMeta(root, dir);
  const readerPath = join(abs, READER_FILE);
  const archivePath = join(abs, ARCHIVE_FILE);
  const hasUrlAsTitle = isUrlWithLogin(meta.title, archivePath);
  if (existsSync(readerPath)) return { dir, meta, text: readerText(readFileSync(readerPath, "utf8")), hasReader: true, hasUrlAsTitle };
  const text = existsSync(archivePath) ? archiveText(readFileSync(archivePath, "utf8")) : "";
  return { dir, meta, text, hasReader: false, hasUrlAsTitle };
}

export const withMeta = (root: string, entry: FolderEntry, meta: PageMeta): FolderEntry =>
  ({ ...entry, meta, hasUrlAsTitle: isUrlWithLogin(meta.title, join(root, entry.dir, ARCHIVE_FILE)) });

export function scanLibrary(root: string): { entries: FolderEntry[]; skipped: Skipped[] } {
  const entries: FolderEntry[] = [];
  const skipped: Skipped[] = [];
  const seen = new Map<string, string>();
  for (const dir of listCaptureFolders(root)) {
    let entry: FolderEntry;
    try {
      entry = readCaptureFolder(root, dir);
    } catch (err) {
      skipped.push({ dir, reason: (err as Error).message });
      continue;
    }
    const other = seen.get(entry.meta.id);
    if (other) {
      skipped.push({ dir, reason: `id ${entry.meta.id} is already used by ${other}`, usedBy: other });
      continue;
    }
    seen.set(entry.meta.id, dir);
    entries.push(entry);
  }
  return { entries, skipped };
}
