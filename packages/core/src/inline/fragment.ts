import type { Resource } from "../resources.ts";
import { toDataUri, toListDataUri } from "./datauri.ts";

export function percentDecoded(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const decoded: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i] === 0x25 ? String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0) : "";
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      decoded.push(parseInt(hex, 16));
      i += 2;
    } else decoded.push(bytes[i]!);
  }
  return Uint8Array.from(decoded);
}

export function fragmentId(hash: string): string {
  return hash.replace(/(?:%[\da-f]{2})+/gi, (run) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(percentDecoded(run)));
}

export type FileUri = (file: Resource, url: string) => string;

function fragmentOf(url: string, uri: string): string {
  return uri.startsWith("data:image/svg+xml") ? new URL(url).hash.replaceAll("\\", "%5C") : "";
}

export const fileUri: FileUri = (file, url) => {
  const uri = toDataUri(file.bytes, file.mime);
  return uri + fragmentOf(url, uri);
};

export const listFileUri: FileUri = (file, url) => {
  const uri = toListDataUri(file.bytes, file.mime);
  return uri + fragmentOf(url, uri);
};

export function pageElementId(url: string, page: string | undefined): string | null {
  const at = url.indexOf("#");
  return at >= 0 && url.slice(0, at) === page ? fragmentId(url.slice(at + 1)) || null : null;
}

export function localRef(id: string): string {
  return /^[\w-]+$/.test(id) ? `url(#${id})` : `url("#${id.replace(/["\\\n]/g, (c) => (c === "\n" ? "\\a " : `\\${c}`))}")`;
}
