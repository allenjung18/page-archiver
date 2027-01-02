import { stripVTControlCharacters } from "node:util";

export function printable(text: string): string {
  return text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ");
}

export function printableLines(text: string): string {
  return stripVTControlCharacters(text).split("\n").map(printable).join("\n");
}
