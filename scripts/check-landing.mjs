#!/usr/bin/env node
// Checks the landing page before it is deployed (apps/landing). It reads the files and needs no network:
//
//   node scripts/check-landing.mjs
//
// - both pages exist and every relative link, image and stylesheet in them points at a file that exists;
// - every #anchor points at an id in the same page;
// - the English and the Portuguese page have the same ids, and each links to the other one;
// - neither page loads a script, a font or anything from another host (the Vercel headers forbid it);
// - vercel.json is valid JSON and carries the Content-Security-Policy.
// It exits 1 and lists every problem it found.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "apps", "landing");
const pages = { en: join(root, "index.html"), pt: join(root, "pt-br", "index.html") };
const problems = [];
const fail = (message) => problems.push(message);

const read = (path) => {
  if (!existsSync(path)) {
    fail(`missing file: ${path}`);
    return "";
  }
  return readFileSync(path, "utf8");
};

const html = { en: read(pages.en), pt: read(pages.pt) };
const css = read(join(root, "styles.css"));

for (const [name, text] of Object.entries(html)) {
  if (!text) continue;
  const where = name === "en" ? "index.html" : "pt-br/index.html";
  const base = dirname(pages[name]);

  const ids = new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, ref] of text.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    if (ref.startsWith("#")) {
      if (ref.length > 1 && !ids.has(ref.slice(1))) fail(`${where}: anchor ${ref} has no matching id`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      if (!ref.startsWith("https://")) fail(`${where}: ${ref} is not https`);
      // External links are fine as links; what is not fine is loading from them (checked below).
    } else {
      const target = resolve(base, ref.split("#")[0].split("?")[0]);
      const exists = existsSync(target) && (!statSync(target).isDirectory() || existsSync(join(target, "index.html")));
      if (!exists) fail(`${where}: ${ref} does not exist`);
    }
  }

  if (/<script\b/i.test(text)) fail(`${where}: contains a <script>, which the Content-Security-Policy would block`);
  if (/<link[^>]+href="https?:/i.test(text)) fail(`${where}: loads a stylesheet or icon from another host`);
  if (/<(?:img|source|iframe)[^>]+src="https?:/i.test(text)) fail(`${where}: loads media from another host`);
  if (/\sstyle="/i.test(text)) fail(`${where}: has an inline style attribute, which the Content-Security-Policy would block`);
  if (/<style\b/i.test(text)) fail(`${where}: has a <style> element, which the Content-Security-Policy would block`);
}

if (/@import|url\(\s*["']?https?:/i.test(css)) fail("styles.css loads something from another host");

if (html.en && html.pt) {
  const idsOf = (text) => [...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const en = idsOf(html.en);
  const pt = idsOf(html.pt);
  for (const id of en) if (!pt.includes(id)) fail(`id "${id}" is in the English page but not in the Portuguese one`);
  for (const id of pt) if (!en.includes(id)) fail(`id "${id}" is in the Portuguese page but not in the English one`);
  if (!/<html lang="en">/.test(html.en)) fail('index.html must declare <html lang="en">');
  if (!/<html lang="pt-BR">/.test(html.pt)) fail('pt-br/index.html must declare <html lang="pt-BR">');
  if (!html.en.includes('href="pt-br/index.html"')) fail("index.html does not link to pt-br/index.html");
  if (!html.pt.includes('href="../index.html"')) fail("pt-br/index.html does not link back to ../index.html");
}

const vercelPath = join(root, "vercel.json");
if (!existsSync(vercelPath)) {
  fail("apps/landing/vercel.json is missing");
} else {
  try {
    const config = JSON.parse(readFileSync(vercelPath, "utf8"));
    const headers = (config.headers ?? []).flatMap((entry) => entry.headers ?? []);
    if (!headers.some((header) => header.key === "Content-Security-Policy")) fail("vercel.json has no Content-Security-Policy header");
  } catch (error) {
    fail(`vercel.json is not valid JSON: ${error.message}`);
  }
}

if (problems.length > 0) {
  console.error(`landing check: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log("landing check: ok (2 pages, links, anchors, ids, no external loads, vercel.json)");
