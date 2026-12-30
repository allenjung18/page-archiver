import { stripVTControlCharacters } from "node:util";

export function size(bytes: number): string {
  const kb = Math.max(1, Math.round(bytes / 1024));
  return kb >= 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${kb} KB`;
}

export function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, " ");
}

export function printableLines(text: string): string {
  return stripVTControlCharacters(text).split("\n").map(printable).join("\n");
}
