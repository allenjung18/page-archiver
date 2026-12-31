import type { Page } from "playwright";
import { parseDocument } from "../dom.ts";
import { frameName, withoutDataContent } from "../frames.ts";
import { SERVER_PAGE } from "../page-url.ts";
import { showsServerPage } from "../server-page.ts";

export const MHTML_FILE = "archive.mhtml";

export async function captureMhtml(page: Page): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { data } = await cdp.send("Page.captureSnapshot", { format: "mhtml" });
    refuseServerCopy(data);
    return data;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

const TOKEN_NAME = new RegExp([..."pa-token"].join(String.raw`(?:=\r?\n)?`));

function refuseServerCopy(mhtml: string): void {
  if (!TOKEN_NAME.test(mhtml)) return;
  const holds = parseMhtml(mhtml).parts.some(({ type, body }) => type.includes("html") && showsServerPage(parseDocument(body.toString("utf8"))));
  if (holds) throw new Error(`it would hold ${SERVER_PAGE}`);
}

export interface MhtmlPart {
  headers: Record<string, string>;
  type: string;
  location: string | null;
  body: Buffer;
}

export interface Mhtml {
  headers: Record<string, string>;
  boundary: string;
  parts: MhtmlPart[];
}

export class MhtmlError extends Error {}

const quoted = (line: string) => JSON.stringify(withoutDataContent(line).slice(0, 60));

function parseHeaders(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  let last: string | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (last === null) throw new MhtmlError(`continuation line before any header: ${quoted(line)}`);
      out[last] += " " + line.trim();
      continue;
    }
    const m = /^([!-9;-~]+):\s*(.*)$/.exec(line);
    if (!m) throw new MhtmlError(`not a header line: ${quoted(line)}`);
    last = m[1]!.toLowerCase();
    out[last] = m[2]!.trim();
  }
  return out;
}

function param(value: string, name: string): string | null {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(value);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function splitHead(text: string): [string, string] {
  const m = /\r?\n\r?\n/.exec(text);
  if (!m) throw new MhtmlError("no empty line after the headers");
  return [text.slice(0, m.index), text.slice(m.index + m[0].length)];
}

function decodeQuotedPrintable(text: string): Buffer {
  const bytes: number[] = [];
  const soft = text.replace(/=\r?\n/g, "");
  for (let i = 0; i < soft.length; i++) {
    const c = soft.charCodeAt(i);
    if (c === 0x3d) {
      const hex = soft.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) throw new MhtmlError(`bad quoted-printable escape =${hex}`);
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (c > 0xff) {
      bytes.push(...Buffer.from(soft[i]!, "utf8"));
    } else {
      bytes.push(c);
    }
  }
  return Buffer.from(bytes);
}

function decodeBody(body: string, encoding: string): Buffer {
  switch (encoding) {
    case "quoted-printable":
      return decodeQuotedPrintable(body);
    case "base64": {
      const compact = body.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) throw new MhtmlError("bad base64 body");
      return Buffer.from(compact, "base64");
    }
    case "":
    case "7bit":
    case "8bit":
    case "binary":
      return Buffer.from(body, "latin1");
    default:
      throw new MhtmlError(`unknown Content-Transfer-Encoding ${encoding}`);
  }
}

export function parseMhtml(text: string): Mhtml {
  const [headBlock, rest] = splitHead(text);
  const headers = parseHeaders(headBlock);
  const contentType = headers["content-type"] ?? "";
  if (!/^multipart\/related\b/i.test(contentType)) throw new MhtmlError(`not multipart/related: ${contentType || "no Content-Type"}`);
  const boundary = param(contentType, "boundary");
  if (!boundary) throw new MhtmlError("no boundary in the Content-Type");

  const delimiter = `--${boundary}`;
  const lines = rest.split(/\r?\n/);
  const chunks: string[][] = [];
  let current: string[] | null = null;
  let closed = false;
  for (const line of lines) {
    if (closed) break;
    if (line === `${delimiter}--` || line.trimEnd() === `${delimiter}--`) {
      if (current) chunks.push(current);
      current = null;
      closed = true;
    } else if (line === delimiter || line.trimEnd() === delimiter) {
      if (current) chunks.push(current);
      current = [];
    } else if (current) {
      current.push(line);
    }
  }
  if (!closed) throw new MhtmlError(`no closing delimiter ${delimiter}--`);
  if (chunks.length === 0) throw new MhtmlError("no parts");

  const parts = chunks.map((chunkLines, i): MhtmlPart => {
    const [partHead, partBody] = splitHead(chunkLines.join("\r\n"));
    const h = parseHeaders(partHead);
    const type = (h["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!type) throw new MhtmlError(`part ${i + 1} has no Content-Type`);
    let body: Buffer;
    try {
      body = decodeBody(partBody, (h["content-transfer-encoding"] ?? "").toLowerCase());
    } catch (err) {
      throw new MhtmlError(`part ${i + 1} (${frameName(h["content-location"] ?? type)}): ${(err as Error).message}`);
    }
    return { headers: h, type, location: h["content-location"] ?? null, body };
  });
  return { headers, boundary, parts };
}
