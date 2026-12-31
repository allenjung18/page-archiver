const CHARACTER = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Bopomofo}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\u30FC\uFF70\uFF9E\uFF9F]\p{M}*`;
const ONE = new RegExp(CHARACTER, "gu");
const ANY = new RegExp(CHARACTER, "u");
const GAP = "\x1f";
const TERM = /"(?:[^"]|"")*"|[\w\u0080-\u{10FFFF}]+/gu;
const SCRIPTS_WITH_MARKS = [[0x0e00, 0x0eff], [0x1000, 0x109f], [0x1780, 0x17ff]] as const;

export const isUnspaced = (text: string): boolean => ANY.test(text);

export const spread = (text: string): string => text.replace(ONE, `${GAP}$&${GAP}`).replaceAll(GAP + GAP, GAP);

export const closeUp = (text: string): string => text.replaceAll(GAP, "");

export const spreadQuery = (match: string): string =>
  match.replace(TERM, (term) => (!isUnspaced(term) ? term : term.startsWith('"') ? spread(term) : `"${spread(term)}"`));

export function wordMarks(): string {
  const marks: string[] = [];
  for (const [first, last] of SCRIPTS_WITH_MARKS) {
    for (let code = first; code <= last; code++) {
      const char = String.fromCodePoint(code);
      if (/\p{M}/u.test(char)) marks.push(char);
    }
  }
  return marks.join("");
}
