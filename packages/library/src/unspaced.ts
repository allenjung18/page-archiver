const CHARACTER = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Bopomofo}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\u30FC\uFF70\uFF9E\uFF9F]\p{M}*`;
const ONE = new RegExp(CHARACTER, "gu");
const ANY = new RegExp(CHARACTER, "u");
const GAP = "\x1f";
const WAS_APART = "\u0331";
const APART = /[\u3040-\u30ff][\u3099\u309a]/gu;
const JOINED = new RegExp(`[\\u3040-\\u30ff]${WAS_APART}`, "gu");
const LAST = new RegExp(`${CHARACTER}$`, "u");
const TERM = /"(?:[^"]|"")*"|[\w\u0080-\u{10FFFF}]+/gu;
const SCRIPTS_WITH_MARKS = [[0x0e00, 0x0eff], [0x1000, 0x109f], [0x1780, 0x17ff]] as const;

export const isUnspaced = (text: string): boolean => ANY.test(text);

export const endsUnspaced = (text: string): boolean => LAST.test(text.slice(-16));

function joinMark(pair: string): string {
  const kana = pair.normalize("NFC");
  return kana.length === 1 ? kana + WAS_APART : pair;
}

function partMark(kana: string): string {
  const pair = kana[0]!.normalize("NFD");
  return pair.length === 2 ? pair : kana;
}

export const spread = (text: string): string => text.replace(APART, joinMark).replace(ONE, `${GAP}$&${GAP}`).replaceAll(GAP + GAP, GAP);

export const closeUp = (text: string): string => text.replaceAll(GAP, "").replace(JOINED, partMark);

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
