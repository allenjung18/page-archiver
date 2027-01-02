import { listedUrl, type PageMeta } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { reading } from "./shape.ts";

export const CUT_WARNING = "the file does not match its own hash: it was edited or cut short after it was saved";

export const isWhole = ({ warnings }: Partial<Pick<PageMeta, "warnings">>): boolean => !(Array.isArray(warnings) && warnings.includes(CUT_WARNING));

export function urlKey(url: string): string {
  try {
    const u = new URL(listedUrl(url));
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

export const VERSIONS_VIEW = `
CREATE VIEW IF NOT EXISTS page_versions AS
  SELECT p.*,
         ROW_NUMBER() OVER (PARTITION BY p.url_key ORDER BY p.captured_at, p.is_whole, p.id) AS version,
         COUNT(*) OVER (PARTITION BY p.url_key) AS versions
  FROM pages p`;

export const LATEST = "9999-12-31T23:59:59.999Z";

export interface VersionRef {
  id: string;
  capturedAt: string;
  version: number;
}

export interface Place {
  isWhole: boolean;
  id: string;
}

const LAST: Place = { isWhole: true, id: "~" };

export function previousVersion(db: Database.Database, url: string, at: string, self = "", before = LAST): VersionRef | null {
  const row = reading(db, () =>
    db
      .prepare(
        `SELECT id, captured_at AS capturedAt, version FROM page_versions
         WHERE url_key = ? AND (captured_at, is_whole, id) < (?, ?, ?) AND id <> ? ORDER BY captured_at DESC, is_whole DESC, id DESC LIMIT 1`,
      )
      .get(urlKey(url), at, before.isWhole ? 1 : 0, before.id, self),
  ) as VersionRef | undefined;
  return row ?? null;
}

export function isLaterVersionOf(db: Database.Database, id: string, earlier: string): boolean {
  const before = `WITH RECURSIVE line(id) AS (VALUES(?) UNION SELECT p.version_of FROM pages p JOIN line USING (id)) SELECT 1 FROM line WHERE id = ?`;
  return reading(db, () => db.prepare(before).get(id, earlier)) !== undefined;
}

export function versionsOf(db: Database.Database, url: string): VersionRef[] {
  return reading(db, () => db.prepare(`SELECT id, captured_at AS capturedAt, version FROM page_versions WHERE url_key = ? ORDER BY version`).all(urlKey(url))) as VersionRef[];
}
