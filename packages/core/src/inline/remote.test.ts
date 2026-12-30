import { describe, expect, it } from "vitest";
import { parseDocument } from "../dom.ts";
import { finishArchive } from "../finish.ts";
import { setRemoteAside } from "./remote.ts";

const X = "http://evil.test/x.png";
const STAMP = { sourceUrl: "https://made.test/p", canonicalUrl: null, capturedAt: new Date(0), captureId: undefined, toolVersion: "0.0.0", warnings: [] };

function finished(body: string): string {
  const { html } = finishArchive(parseDocument(`<!doctype html><title>T</title><body>${body}</body>`), STAMP, setRemoteAside);
  return /<body>([\s\S]*)<\/body>/.exec(html)![1]!;
}

const aside = (name: string, value = X) => `data-page-archiver-unfetched-${name}="${value}"`;
const NO_URL = `url("data:,") /* page-archiver unfetched: ${X} */`;
const NO_URL_ATTRIBUTE = NO_URL.replaceAll('"', "&quot;");

describe("setRemoteAside, as the archive is written", () => {
  it.each([
    [`<img src="${X}">`, `<img ${aside("src")}>`],
    [`<img srcset="${X} 2x">`, `<img ${aside("srcset", `${X} 2x`)}>`],
    [`<picture><source srcset="${X}"></picture>`, `<picture><source ${aside("srcset")}></picture>`],
    [`<input type="image" src="${X}">`, `<input type="image" ${aside("src")}>`],
    [`<video poster="${X}" src="${X}"></video>`, `<video ${aside("src")} ${aside("poster")}></video>`],
    [`<audio src="${X}"><source src="${X}"><track src="${X}"></audio>`, `<audio ${aside("src")}><source ${aside("src")}><track ${aside("src")}></audio>`],
    [`<iframe src="${X}"></iframe>`, `<iframe ${aside("src")}></iframe>`],
    [`<embed src="${X}">`, `<embed ${aside("src")}>`],
    [`<object data="${X}"></object>`, `<object ${aside("data")}></object>`],
    [`<link rel="stylesheet" href="${X}">`, `<link rel="stylesheet" ${aside("href")}>`],
    [`<link rel="shortcut icon" href="${X}">`, `<link rel="shortcut icon" ${aside("href")}>`],
    [`<table background="${X}"></table>`, `<table ${aside("background")}></table>`],
    [`<p style="background: url(${X})"></p>`, `<p style="background: ${NO_URL_ATTRIBUTE}"></p>`],
    [`<style>a { background: url(data:,), url(${X}) }</style>`, `<style>a { background: url(data:,), ${NO_URL} }</style>`],
    [`<style>a { background: image-set("${X}" 1x) }</style>`, `<style>a { background: image-set(${NO_URL} 1x) }</style>`],
    [`<style>@import "${X}";</style>`, `<style>/* page-archiver unfetched @import: ${X} */</style>`],
    [`<style>@import url(it's); a { color: red }</style>`, `<style>/* page-archiver unfetched @import: (not understood) */ a { color: red }</style>`],
    [`<style><!--@import "${X}";--></style>`, `<style><!--/* page-archiver unfetched @import: ${X} */--></style>`],
    [`<style>@import "${X}" @import "b"; a { color: red }</style>`, `<style>/* page-archiver unfetched @import: ${X} */ a { color: red }</style>`],
    [`<style>@import "${X}" supports(#url(a" ));") b;c); a { color: red }</style>`, `<style>/* page-archiver unfetched @import: ${X} */ a { color: red }</style>`],
    [`<style>a { b: image-set(if(style(--c: #url(a" )")): d), "${X}" 1x) }</style>`, `<style>a { b: image-set(if(style(--c: #url(a" )")): d), ${NO_URL} 1x) }</style>`],
    [`<style> @layer a /*;@import "${X}";*/;</style>`, `<style>@page-archiver no-preload; @layer a /*;@import "${X}";*/;</style>`],
    [`<link rel="stylesheet" href="data:text/css,a{}">`, `<link rel="stylesheet" ${aside("href", "data:text/css,a{}")}>`],
    [`<style>@namespace a url(b); c { background: url(${X}) }</style>`, `<style>@namespace a url(b); c { background: ${NO_URL} }</style>`],
    [`<svg><image xlink:href="${X}"></image><use href="${X}"></use></svg>`, `<svg><image ${aside("href")}></image><use ${aside("href")}></use></svg>`],
    [`<svg><filter><feImage href="${X}"></feImage></filter></svg>`, `<svg><filter><feImage ${aside("href")}></feImage></filter></svg>`],
    [`<svg><rect fill="url(${X})" cursor="url(${X})"></rect></svg>`, `<svg><rect fill="${NO_URL_ATTRIBUTE}" cursor="${NO_URL_ATTRIBUTE}"></rect></svg>`],
    [
      `<svg><image><animate attributeName="href" values="#a;${X}"></animate></image></svg>`,
      `<svg><image><animate attributeName="href" values="#a;data:," ${aside("values")}></animate></image></svg>`,
    ],
    [`<svg><rect><set attributeName="fill" to="url(${X})"></set></rect></svg>`, `<svg><rect><set attributeName="fill" to="${NO_URL_ATTRIBUTE}"></set></rect></svg>`],
    [`<div><template shadowrootmode="open"><img src="${X}"></template></div>`, `<div><template shadowrootmode="open"><img ${aside("src")}></template></div>`],
    [`<iframe srcdoc="<img src='${X}'>"></iframe>`, `<iframe srcdoc="<html><head></head><body><img ${aside("src").replaceAll('"', "&quot;")}></body></html>"></iframe>`],
  ])("sets the remote URL of %s aside", (body, written) => {
    expect(finished(body)).toBe(written);
  });

  it.each([
    [`<a href="${X}">${X}</a>`],
    [`<svg><a href="${X}"><set attributeName="href" to="${X}"></set></a></svg>`],
    [`<svg><image xlink:href="${X}" href="data:,"></image></svg>`],
    [`<input type="text" src="${X}">`],
    [`<form action="${X}"><q cite="${X}"></q></form>`],
    [`<link rel="canonical" href="${X}"><meta property="og:image" content="${X}">`],
    [`<svg><rect><set attributeName="width" to="url(${X})"></set></rect></svg>`],
    [`<img src="data:image/png;base64,AA==" alt="${X}" data-src="${X}">`],
    [`<img src="pictures/x.png"><style>a { background: url(x.png) } /* url(${X}) */ b::before { content: "url(${X})" }</style>`],
    [`<style>@namespace url(${X}); @n\\61mespace /* */ s url("${X}"); a { color: red }</style>`],
    [`<style>/* @import "${X}"; */ a { color: red } /* @import "${X}"; */</style>`],
    [`<style>@layer a; /* page-archiver unfetched @import: ${X} */</style>`],
    [`<link rel="icon" href="data:,">`],
    [`<link rel="stylesheet" href=""><constructor href="${X}"></constructor>`],
    [`<div style="--x: '${X}'">url(${X})</div>`],
  ])("leaves %s as it is", (body) => {
    expect(finished(body)).toBe(body);
  });
});
