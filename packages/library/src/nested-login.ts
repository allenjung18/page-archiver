const PERCENT = "%(?:25)*";
const COLON = `(?::|${PERCENT}3A)`;
const SLASH = String.raw`(?:[\\/]|${PERCENT}(?:2F|5C))`;
const AT = `(?:@|${PERCENT}40)`;
const NEXT_FIELD = String.raw`[\w.-]+=`;
const IN_WRITTEN = String.raw`(?:[^\\/?#"<>&]|&(?!${NEXT_FIELD}))`;
const IN_ENCODED = String.raw`(?:(?!%\k<depth>(?:2F|5C|3F|23|22|3C|3E|26[\w.-]+%\k<depth>3D))${IN_WRITTEN})`;
const SITE = String.raw`[\w-]+(?:\.[\w-]+)+(?:${COLON}\d+)?`;
const STOP = String.raw`(?:[.,;:!?)\]]|${PERCENT}(?:2C|3B|3A|21|29))*`;
const BLANK_OR_PATH = String.raw`(?:[\s+]|${PERCENT}(?:20|09|0A|0D|2F|3F|23))`;
const NOT_A_SITE = `(?!${SITE}${STOP}${BLANK_OR_PATH}(?:(?!${COLON})${IN_WRITTEN}){0,1024}?${AT})`;

const WRITTEN = new RegExp(String.raw`((?:https?:[\\/]*(?!${PERCENT}(?:2F|5C))|[a-z][a-z\d+.-]{0,30}:[\\/]{2,}))${NOT_A_SITE}${IN_WRITTEN}{1,1024}${AT}`, "gi");
const ENCODED = new RegExp(String.raw`([a-z][a-z\d+.-]{0,30}${COLON}%(?<depth>(?:25)*)(?:2F|5C)${SLASH}*)${NOT_A_SITE}${IN_ENCODED}{1,1024}${AT}`, "gi");
const OWN_HOST = /^\s*[a-z][a-z\d+.-]*:[\\/]*[^\\/?#]*/i;
const HAS_AT = new RegExp(AT);
const FIRST_COLON = new RegExp(COLON, "i");

const joined = (url: string): string => url.replace(/[\t\n\r]/g, "");

export function listedUrl(url: string): string {
  if (!HAS_AT.test(url)) return url;
  const written = joined(url);
  const [own = ""] = OWN_HOST.exec(written) ?? [];
  const safe = own + written.slice(own.length).replace(WRITTEN, "$1").replace(ENCODED, "$1");
  return safe === written ? url : safe;
}

function startsWithLogin(address: string): boolean {
  const [first] = joined(address).split(/[\\/?#]/, 1);
  const colon = first!.search(FIRST_COLON);
  return colon >= 0 && HAS_AT.test(first!.slice(colon));
}

export const hidesLogin = (address: string): boolean => listedUrl(address) !== address || startsWithLogin(address);
