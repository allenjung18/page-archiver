import { stripVTControlCharacters } from "node:util";

export function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, " ");
}

export function printableLines(text: string): string {
  return stripVTControlCharacters(text).split("\n").map(printable).join("\n");
}
