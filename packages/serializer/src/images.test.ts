// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { snapshot } from "./snapshot.ts";

function setCurrentSrc(img: Element, url: string): void {
  Object.defineProperty(img, "currentSrc", { value: url, configurable: true });
}

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("snapshot: images", () => {
  it("writes currentSrc into src and removes srcset, sizes and loading", () => {
    document.body.innerHTML = `<img src="/small.png" srcset="/small.png 1x, /big.png 2x" sizes="100vw" loading="lazy" alt="a">`;
    const img = document.querySelector("img")!;
    setCurrentSrc(img, "http://site.test/big.png");
    const snap = snapshot();
    const out = new DOMParser().parseFromString(snap.html, "text/html").querySelector("img")!;
    expect(out.getAttribute("src")).toBe("http://site.test/big.png");
    for (const name of ["srcset", "sizes", "loading"]) expect(out.hasAttribute(name), name).toBe(false);
    expect(out.getAttribute("alt")).toBe("a");
    expect(snap.manifest).toContain("http://site.test/big.png");
    expect(img.getAttribute("srcset")).toBe("/small.png 1x, /big.png 2x");
  });

  it.each(["data-src", "data-lazy-src", "data-original", "data-lazyload"])("falls back to %s when the image never got a URL", (name) => {
    document.body.innerHTML = `<base href="http://site.test/news/"><img ${name}=" later.png " alt="b">`;
    setCurrentSrc(document.querySelector("img")!, "");
    const snap = snapshot();
    const out = new DOMParser().parseFromString(snap.html, "text/html").querySelector("img")!;
    expect(out.getAttribute("src")).toBe("http://site.test/news/later.png");
    expect(snap.manifest).toEqual(["http://site.test/news/later.png"]);
  });

  it("leaves a <picture> with no <img> as it is", () => {
    document.body.innerHTML = `<picture><source srcset="/a.webp"></picture>`;
    expect(snapshot().html).toContain(`<picture><source srcset="/a.webp"></picture>`);
  });

  it("collapses <picture> to its <img>", () => {
    document.body.innerHTML = `<p><picture><source srcset="/a.webp" type="image/webp"><img src="/a.png" alt="c"></picture></p>`;
    setCurrentSrc(document.querySelector("img")!, "http://site.test/a.webp");
    const snap = snapshot();
    const doc = new DOMParser().parseFromString(snap.html, "text/html");
    expect(doc.querySelector("picture")).toBeNull();
    expect(doc.querySelector("source")).toBeNull();
    expect(doc.querySelector("p > img")?.getAttribute("src")).toBe("http://site.test/a.webp");
  });

  it.each([
    ["a stylesheet", `<link rel="stylesheet" href="a.css">`, "href", "a.css"],
    ["an icon", `<link rel="icon" href="a.png">`, "href", "a.png"],
    ["a poster", `<video poster="a.png"></video>`, "poster", "a.png"],
  ])("writes the URL of %s as an absolute one and lists it in the manifest", (_what, markup, name, file) => {
    document.body.innerHTML = markup;
    const video = document.querySelector("video");
    if (video) Object.defineProperty(video, "poster", { value: `http://site.test/${file}` });
    const snap = snapshot();
    const out = new DOMParser().parseFromString(snap.html, "text/html").querySelector(`[${name}]`)!;
    expect(out.getAttribute(name)).toBe(`http://site.test/${file}`);
    expect(snap.manifest).toEqual([`http://site.test/${file}`]);
  });

  it.each(["data:image/png;base64,AAAA", "blob:http://site.test/1234", "about:blank"])("keeps %s out of the manifest", (url) => {
    document.body.innerHTML = `<img src="${url}" alt="">`;
    setCurrentSrc(document.querySelector("img")!, url);
    expect(snapshot().manifest).toEqual([]);
  });
});
