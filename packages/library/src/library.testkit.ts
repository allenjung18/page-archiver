import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { importHtml, META_FILE, type Archive, type PageMeta } from "@page-archiver/core";
import Database from "better-sqlite3";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library, type LibraryErrorKind } from "./library.ts";

export function save(opts: { url: string; title: string; site?: string; body: string; savedAt: string }): string {
  const site = opts.site ? `<meta property="og:site_name" content="${opts.site}">` : "";
  const paragraphs = [opts.body, "The rest of the article is ordinary prose about the weather, the tides and the harbour, long enough that a reader view finds it worth keeping as the main text."]
    .map((p) => `<p>${p}</p>`)
    .join("\n");
  return `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${opts.url}
 saved date: ${opts.savedAt}
--><head><meta charset="utf-8"><title>${opts.title}</title>${site}</head>
<body><nav>Home · About</nav><article><h1>${opts.title}</h1>${paragraphs}</article></body></html>`;
}

export const failure = (kind: LibraryErrorKind, message: RegExp | string): unknown =>
  expect.objectContaining({ kind, message: typeof message === "string" ? expect.stringContaining(message) : expect.stringMatching(message) });

export const ARTICLES = [
  { url: "https://gazette.example/tides", title: "Tides of the Inner Basin", site: "The Harbour Gazette", body: "The basin floods twice a day and the quayside cafés move their chairs.", savedAt: "2026-03-12T10:00:00Z" },
  { url: "https://blog.example/kelp", title: "Kelp in Winter", body: "Holdfasts grip the rock; the zanzibarite shelf is where the urchins gather.", savedAt: "2026-05-01T08:30:00Z" },
  { url: "https://notes.example/bells", title: "The Fog Bell", body: "No ships. Fog. I rang the bell all night, said the keeper's ledger.", savedAt: "2026-07-20T22:15:00Z" },
];

export const idIn = (dir: string) => (JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as PageMeta).id;

export function fileIn(tmp: string, name: string, html: string): string {
  const p = join(tmp, name);
  writeFileSync(p, html);
  return p;
}

export async function seededLibrary(): Promise<{ tmp: string; lib: Library }> {
  const tmp = mkdtempSync(join(tmpdir(), "pa-library-"));
  const lib = openLibrary(join(tmp, "lib"));
  for (const [i, a] of ARTICLES.entries()) await lib.importFile(fileIn(tmp, `a${i}.html`, save(a)), { tags: i === 0 ? ["sea", "news"] : ["sea"] });
  return { tmp, lib };
}

export function removeLibrary(lib: Library, tmp: string): void {
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
}

export const BEFORE_THE_ID = "DROP TRIGGER pages_unspaced; DROP TABLE pages_fts_unspaced; DROP TABLE pages_left_out; PRAGMA application_id = 0";

export function reopened(lib: Library, opts?: Parameters<typeof openLibrary>[1]): Library {
  lib.close();
  return openLibrary(lib.root, opts);
}

export const leftoversIn = (lib: Library) => readdirSync(lib.root).filter((n) => /^\.(tagging|delet)/.test(n));

export function holdWriteLockOn(lib: Library): Database.Database {
  const other = new Database(join(lib.root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  return other;
}

export function whenTheFoldersAreRead(run: () => void): void {
  const exec = Database.prototype.exec;
  vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql: string) {
    if (sql === "ATTACH '' AS beside") run();
    return exec.call(this, sql);
  });
}

export const newPage = () => importHtml(save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>", savedAt: "2027-05-01T08:30:00Z" }), { tags: ["own"] });

export function onceWritten(archive: Archive, run: () => void): Archive {
  let { files } = archive;
  return Object.defineProperty(archive, "files", {
    get: () => files,
    set(written: Archive["files"]) {
      files = written;
      run();
    },
  });
}
