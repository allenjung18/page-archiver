type BufferLike = { from(b: ArrayBufferLike, offset: number, length: number): { toString(enc: "base64"): string } };

export function base64(bytes: Uint8Array): string {
  const B = (globalThis as { Buffer?: BufferLike }).Buffer;
  if (B) return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK * 3) {
    let bin = "";
    const part = bytes.subarray(i, i + CHUNK * 3);
    for (let j = 0; j < part.length; j += CHUNK) bin += String.fromCharCode(...part.subarray(j, j + CHUNK));
    out += btoa(bin);
  }
  return out;
}

export function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

const BYTE_ORDER_MARKS = { "\u00ef\u00bb\u00bf": "utf-8", "\u00fe\u00ff": "utf-16be", "\u00ff\u00fe": "utf-16le" };

function encodingOf(label: string | undefined): string | null {
  try {
    return label ? new TextDecoder(label).encoding : null;
  } catch {
    return null;
  }
}

export function charsetOf(binary: string, mediaType: string): string | null {
  const mark = Object.entries(BYTE_ORDER_MARKS).find(([bytes]) => binary.startsWith(bytes))?.[1];
  const declared = mark ?? encodingOf(/;\s*charset="?([^;",\s]+)/i.exec(mediaType)?.[1]);
  return declared ?? encodingOf(/<meta[^>]*charset\s*=\s*["']?([^\s"'/>;]+)/i.exec(binary.slice(0, 1024))?.[1]);
}

export function decodeBinary(binary: string, charset: string): string {
  return new TextDecoder(charset).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}
