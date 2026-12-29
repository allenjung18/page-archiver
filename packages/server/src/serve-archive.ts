import { readFile } from "node:fs/promises";
import { ARCHIVE_CSP, ARCHIVE_FILE, READER_FILE } from "@page-archiver/core";

export const VIEWS = { original: ARCHIVE_FILE, reader: READER_FILE } as const;
export type View = keyof typeof VIEWS;

export function isView(view: string): view is View {
  return Object.hasOwn(VIEWS, view);
}

export const ARCHIVE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": ARCHIVE_CSP,
  "Content-Type": "text/html; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export async function archiveResponse(path: string, method: string = "GET"): Promise<Response | null> {
  let body: Buffer;
  try {
    body = await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const headers = { ...ARCHIVE_HEADERS, "Content-Length": String(body.byteLength) };
  return new Response(method === "HEAD" ? null : new Uint8Array(body), { status: 200, headers });
}
