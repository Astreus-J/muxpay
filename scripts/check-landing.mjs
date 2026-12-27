#!/usr/bin/env node
// Checks the landing page before it is deployed (apps/landing). It reads the files and needs no network:
//
//   node scripts/check-landing.mjs
//
// - both landing pages and every generated documentation page exist, and every relative link, image and stylesheet in them
//   points at a file that exists;
// - every #anchor points at an id in the same page;
// - the English and the Portuguese landing page have the same ids, and each links to the other one;
// - neither page loads a script, a font or anything from another host (the Vercel headers forbid it);
// - vercel.json is valid JSON and carries the Content-Security-Policy, and the root vercel.json agrees with it.
// It exits 1 and lists every problem it found.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

const htmlFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return htmlFiles(full);
    return entry.name.endsWith(".html") ? [full] : [];
  });

for (const file of htmlFiles(root)) {
  const text = readFileSync(file, "utf8");
  const where = file.slice(root.length + 1);
  const base = dirname(file);

  const ids = new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, ref] of text.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    if (ref.startsWith("#")) {
      if (ref.length > 1 && !ids.has(ref.slice(1))) fail(`${where}: anchor ${ref} has no matching id`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      if (!ref.startsWith("https://")) fail(`${where}: ${ref} is not https`);
      // External links are fine as links; what is not fine is loading from them (checked below).
    } else {
      const [pathPart, anchor] = ref.split("?")[0].split("#");
      const target = resolve(base, pathPart);
      const exists = existsSync(target) && (!statSync(target).isDirectory() || existsSync(join(target, "index.html")));
      if (!exists) fail(`${where}: ${ref} does not exist`);
      else if (anchor && target.endsWith(".html") && !readFileSync(target, "utf8").includes(`id="${anchor}"`))
        fail(`${where}: ${ref} points at an id that is not there`);
    }
  }

  if (/<script\b/i.test(text)) fail(`${where}: contains a <script>, which the Content-Security-Policy would block`);
  if (/<link[^>]+href="https?:/i.test(text)) fail(`${where}: loads a stylesheet or icon from another host`);
  if (/<(?:img|source|iframe)[^>]+src="https?:/i.test(text)) fail(`${where}: loads media from another host`);
  if (/\sstyle="/i.test(text)) fail(`${where}: has an inline style attribute, which the Content-Security-Policy would block`);
  if (/<style\b/i.test(text)) fail(`${where}: has a <style> element, which the Content-Security-Policy would block`);
}

for (const sheet of ["styles.css", "docs.css"]) {
  if (/@import|url\(\s*["']?https?:/i.test(read(join(root, sheet)))) fail(`${sheet} loads something from another host`);
}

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

// The repository root has its own vercel.json, so the site also deploys when the Vercel project's Root Directory is empty
// (it then serves apps/landing). The two files must agree on the headers, or a deploy from one place would differ.
const rootVercelPath = join(root, "..", "..", "vercel.json");
if (!existsSync(rootVercelPath)) {
  fail("vercel.json at the repository root is missing (it makes the site deploy when the Vercel Root Directory is empty)");
} else {
  try {
    const rootConfig = JSON.parse(readFileSync(rootVercelPath, "utf8"));
    const landingConfig = JSON.parse(readFileSync(vercelPath, "utf8"));
    if (rootConfig.outputDirectory !== "apps/landing") fail('vercel.json at the root must set "outputDirectory": "apps/landing"');
    if (rootConfig.buildCommand !== null || rootConfig.installCommand !== null || rootConfig.framework !== null) {
      fail("vercel.json at the root must set framework, buildCommand and installCommand to null: the site has no build");
    }
    if (JSON.stringify(rootConfig.headers) !== JSON.stringify(landingConfig.headers)) {
      fail("the headers in vercel.json at the root and in apps/landing/vercel.json differ; keep them identical");
    }
  } catch (error) {
    fail(`vercel.json at the root is not valid JSON: ${error.message}`);
  }
}

if (problems.length > 0) {
  console.error(`landing check: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
const count = htmlFiles(root).length;
console.log(`landing check: ok (${count} pages, links, anchors, ids, no external loads, vercel.json)`);
