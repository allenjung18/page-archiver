const formats = (names: string[], quote: string) => names.map((name) => `url($U) format(${quote}${name}${quote})`);
const techs = (names: string[]) => names.map((name) => `url($U) tech(${name})`);

const NAMES = ["woff2", "WOFF", "truetype", "opentype", "collection"];
const VARIATIONS = ["woff2-variations", "woff-variations", "truetype-variations", "opentype-variations"];

const TAKEN = [
  "url($U)",
  ...formats([...NAMES, ...VARIATIONS, "\\77 off2"], '"'),
  ...formats([...NAMES, "/**/woff2", " woff2/**/ ", "\\77 off2"], ""),
  "url($U) FORMAT( 'woff2' )",
  "url($U)/**/format(woff2)",
  "url($U) \\66ormat(woff2)",
  'url("$U?format(svg)") format(truetype)',
  ...techs(["features-opentype", "features-aat", "color-COLRv0", "color-COLRv1", "color-sbix", "color-CBDT", "variations", "palettes"]),
  ...techs(["variations, palettes", " /**/VARIATIONS ", "\\76 ariations"]),
  "url($U) format(woff2)/**/tech(variations)",
  "url($U) tech(variations)/**/",
];

const PASSED_OVER = [
  ...formats(["collection-variations", "svg", "embedded-opentype", " woff2", "woff2 ", "", "woff2 supports variations"], '"'),
  ...formats([...VARIATIONS, "svg", "", "woff2 woff", "woff2, woff", '"woff2", "woff"'], ""),
  "url($U) format (woff2)",
  ...techs(["features-graphite", "color-SVG", "incremental", "incremental-patch", "nope", ""]),
  ...techs(["variations palettes", "variations, color-SVG", "color-SVG, variations", "variations,", '"variations"']),
  "url($U) format(woff2) tech(color-SVG)",
  "url($U) format(svg) tech(variations)",
  "url($U) tech(variations) format(woff2)",
  "url($U) format(woff2) format(woff2)",
  "url($U) nope",
  "url($U) format(woff2) nope",
];

export const FONT_ENTRIES: [entry: string, takes: boolean][] = [...TAKEN.map((entry): [string, boolean] => [entry, true]), ...PASSED_OVER.map((entry): [string, boolean] => [entry, false])];
