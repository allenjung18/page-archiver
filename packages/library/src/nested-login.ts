const PERCENT = "%(?:25)*";
const COLON = `(?::|${PERCENT}3A)`;
const SLASH = String.raw`(?:[\\/]|${PERCENT}(?:2F|5C))`;
const AT = `(?:@|${PERCENT}40)`;
const SPACE = String.raw`(?:\s|${PERCENT}(?:20|09|0A|0D))`;
const BLANK = String.raw`(?:\+|${SPACE})`;
const LABEL = String.raw`(?:[\p{L}\p{N}\p{M}_-]|${PERCENT}[89A-F][\dA-F])+`;
const SITE = String.raw`(?:localhost|${LABEL}(?:\.${LABEL})+)`;
const STOP = String.raw`(?:[.,;!?)\]]|${PERCENT}(?:2C|3B|21|29))*`;
const SITE_END = String.raw`(?:\+|['|]|${PERCENT}(?:2F|3F|23|27|7C))`;
const MARKUP = `${PERCENT}(?:22|3C|3E)`;
const FIELD = String.raw`${PERCENT}26[^&=\s]+(?:=|${PERCENT}3D)`;
const NO_PASSWORD = `(?:(?!${COLON})[^]|${COLON}(?:${BLANK}|$))*$`;
const NAME = String.raw`[a-z][a-z\d+.-]{0,30}`;
const NEXT_ADDRESS = String.raw`https?${COLON}|${NAME}:[\\/]{2}`;

const WRITTEN = new RegExp(String.raw`(?<start>https?:[\\/]*(?!${PERCENT}(?:2F|5C)|${BLANK})|${NAME}${COLON}[\\/]{2,})(?<rest>(?:(?!${NEXT_ADDRESS})[^\\/?#"<>])+)`, "giu");
const ENCODED = new RegExp(String.raw`(?<start>${NAME}${COLON}%(?<depth>(?:25)*)(?:2F|5C)${SLASH}*)(?<rest>(?:(?!${NEXT_ADDRESS}|%\k<depth>(?:2F|5C|3F|23))[^\\/?#"<>])+)`, "giu");
const A_SITE = new RegExp(`^(?:${SITE}(?:(?:${COLON}\\d{1,5})?(?:${STOP}(?:${FIELD}|${SPACE})|${MARKUP})|${COLON}${SPACE}|${STOP}${SITE_END}${NO_PASSWORD})|(?:(?!${COLON})[^])*?${MARKUP})`, "iu");
const LATER_LOGIN = new RegExp(`^${AT}(?:(?!${COLON}|${BLANK}|${MARKUP})[^])*${COLON}(?!${BLANK})[^]*${AT}`, "i");
const NEXT_FIELD = /&[^&=\s]+=/;
const FIRST_AT = new RegExp(AT);
const TO_LAST_AT = new RegExp(`^[^]*${AT}`);
const OWN_HOST = /^\s*[a-z][a-z\d+.-]*:[\\/]*[^\\/?#]*/i;
const MOST_PASSES = 10;
const FIRST_COLON = new RegExp(COLON, "i");

const joined = (url: string): string => url.replace(/[\t\n\r]/g, "");

function withoutLogin(authority: string): string {
  const at = authority.search(FIRST_AT);
  const isSite = at < 0 || (A_SITE.test(authority.slice(0, at)) && !LATER_LOGIN.test(authority.slice(at)));
  return isSite ? authority : authority.replace(TO_LAST_AT, "");
}

function withoutLogins(text: string, addresses: RegExp): string {
  const query = text.search(/[?#]/);
  return text.replace(addresses, (...found) => {
    const { start, rest } = found.at(-1) as { start: string; rest: string };
    const isInQuery = query >= 0 && query < (found.at(-3) as number);
    const field = isInQuery ? rest.search(NEXT_FIELD) : -1;
    const end = field < 0 ? rest.length : field;
    return start + withoutLogin(rest.slice(0, end)) + rest.slice(end);
  });
}

export function listedUrl(url: string): string {
  if (!FIRST_AT.test(url)) return url;
  const written = joined(url);
  const [own = ""] = OWN_HOST.exec(written) ?? [];
  let [before, inner] = ["", written.slice(own.length)];
  for (let pass = 0; inner !== before; pass++) {
    if (pass === MOST_PASSES) return `${own}/`;
    [before, inner] = [inner, withoutLogins(withoutLogins(inner, WRITTEN), ENCODED)];
  }
  return own + inner === written ? url : own + inner;
}

function startsWithLogin(address: string): boolean {
  const [first] = joined(address).split(/[\\/?#]/, 1);
  const colon = first!.search(FIRST_COLON);
  return colon >= 0 && FIRST_AT.test(first!.slice(colon));
}

export const hidesLogin = (address: string): boolean => listedUrl(address) !== address || startsWithLogin(address);
