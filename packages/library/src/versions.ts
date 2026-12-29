import type Database from "better-sqlite3";

export function urlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

export const VERSIONS_VIEW = `
CREATE VIEW IF NOT EXISTS page_versions AS
  SELECT p.*,
         ROW_NUMBER() OVER (PARTITION BY p.url_key ORDER BY p.captured_at, p.id) AS version,
         COUNT(*) OVER (PARTITION BY p.url_key) AS versions
  FROM pages p`;

export const LATEST = "9999-12-31T23:59:59.999Z";

export interface VersionRef {
  id: string;
  capturedAt: string;
  version: number;
}

export function previousVersion(db: Database.Database, url: string, at: string, self = "", before = "~"): VersionRef | null {
  const row = db
    .prepare(
      `SELECT id, captured_at AS capturedAt, version FROM page_versions
       WHERE url_key = ? AND (captured_at, id) < (?, ?) AND id <> ? ORDER BY captured_at DESC, id DESC LIMIT 1`,
    )
    .get(urlKey(url), at, before, self) as VersionRef | undefined;
  return row ?? null;
}

export function versionsOf(db: Database.Database, url: string): VersionRef[] {
  return db
    .prepare(`SELECT id, captured_at AS capturedAt, version FROM page_versions WHERE url_key = ? ORDER BY version`)
    .all(urlKey(url)) as VersionRef[];
}
