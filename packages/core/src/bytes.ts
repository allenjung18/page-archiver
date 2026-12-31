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

const UTF_16_TAG = /<\0[a-z]\0[a-z\s/>]\0/i;
const ESCAPE = "\x1b";
const TO_ASCII = new RegExp(`${ESCAPE}\\([BJ]`, "g");
const JAPANESE_RUN = new RegExp(`${ESCAPE}(?:\\$[@B]|\\(I)[^\\x80-\\xff]*?(?=${ESCAPE}\\([BJ]|[\\x80-\\xff]|$)`, "g");

export function readingsOf(binary: string): string[] {
  const withoutRuns = binary.replace(JAPANESE_RUN, (run, start: number) => (binary[start + run.length] === ESCAPE ? "\ufffd" : run));
  return [
    binary.replace(TO_ASCII, ""),
    ...(withoutRuns === binary ? [] : [withoutRuns.replace(TO_ASCII, "")]),
    ...(UTF_16_TAG.test(binary) ? ["utf-16le", "utf-16be"].map((charset) => new TextDecoder(charset).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))) : []),
  ];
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
