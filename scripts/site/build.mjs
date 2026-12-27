#!/usr/bin/env node
// Builds the SDK documentation site from docs/sdk/*.md into apps/landing/docs/ (plain HTML, no script, the same look as
// the landing page), so the landing page and the documentation are one static site.
//
//   node scripts/site/build.mjs           write the pages
//   node scripts/site/build.mjs --check   write nothing; exit 1 if a page on disk is not what the Markdown makes today
//
// The Markdown stays the source of truth: it reads on GitHub too. The generated pages are committed, so the site needs no
// build step on the host (Vercel serves apps/landing as it is), and --check (run by CI) keeps them in step.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeHtml, renderMarkdown } from "./markdown.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE_DIR = join(ROOT, "docs", "sdk");
const OUT_DIR = join(ROOT, "apps", "landing", "docs");
const REPO = "https://github.com/Astreus-J/muxpay";
const BRANCH = "develop";

/** Reading order and the sidebar: [source file, nav label, group]. The first page is the overview, at docs/index.html. */
export const PAGES = [
  ["README.md", "Overview", "Start"],
  ["quickstart.md", "Quickstart", "Start"],
  ["configuration.md", "Configuration", "Start"],
  ["api-reference.md", "API reference", "Reference"],
  ["errors.md", "Errors", "Reference"],
  ["webhooks.md", "Webhooks", "Reference"],
  ["stellar.md", "Sender helper", "Reference"],
  ["recipes.md", "Recipes", "Guides"],
  ["examples.md", "Examples", "Guides"],
  ["troubleshooting.md", "Troubleshooting", "Guides"],
  ["contributing.md", "Contributing", "Guides"],
].map(([file, label, group]) => ({ file, label, group, slug: file === "README.md" ? "" : file.replace(/\.md$/, "") }));

const TOP_LINKS = ["", "quickstart", "api-reference", "recipes"];

const pageFile = (page) => (page.slug === "" ? "index.html" : `${page.slug}/index.html`);

/** The prefix that takes a page of the docs back up to apps/landing, and to docs/ itself. */
const siteRoot = (page) => (page.slug === "" ? "../" : "../../");
const docsRoot = (page) => (page.slug === "" ? "" : "../");

function sdkVersion() {
  return JSON.parse(readFileSync(join(ROOT, "packages", "sdk", "package.json"), "utf8")).version;
}

function makeLinkMapper(page, links) {
  return (href) => {
    if (/^(https?:|mailto:)/.test(href)) return href;
    if (href.startsWith("#")) return href;
    const [pathPart, anchor] = href.split("#");
    const absolute = resolve(SOURCE_DIR, pathPart);
    const target = PAGES.find((candidate) => resolve(SOURCE_DIR, candidate.file) === absolute);
    if (target) {
      links.push({ from: page.file, to: target, anchor });
      return docsRoot(page) + pageFile(target) + (anchor ? `#${anchor}` : "");
    }
    if (!existsSync(absolute)) throw new Error(`${page.file}: the link ${href} points at a file that does not exist`);
    const repoPath = posix.normalize(relative(ROOT, absolute).split("\\").join("/"));
    const kind = statSync(absolute).isDirectory() ? "tree" : "blob";
    return `${REPO}/${kind}/${BRANCH}/${repoPath}${anchor ? `#${anchor}` : ""}`;
  };
}

function navHtml(current) {
  const groups = [...new Set(PAGES.map((page) => page.group))];
  return groups
    .map((group) => {
      const items = PAGES.filter((page) => page.group === group)
        .map((page) => {
          const here = page === current;
          return `<li><a href="${docsRoot(current) + pageFile(page)}"${here ? ' aria-current="page"' : ""}>${escapeHtml(page.label)}</a></li>`;
        })
        .join("\n");
      return `<p class="folio">${escapeHtml(group)}</p>\n<ul>\n${items}\n</ul>`;
    })
    .join("\n");
}

function descriptionOf(html) {
  const match = /<p>([\s\S]*?)<\/p>/.exec(html);
  const text = (match ? match[1] : "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 160 ? `${text.slice(0, 157).trimEnd()}...` : text;
}

function layout(page, rendered, version) {
  const index = PAGES.indexOf(page);
  const title = rendered.headings.find((heading) => heading.level === 1)?.text ?? page.label;
  const previous = PAGES[index - 1];
  const next = PAGES[index + 1];
  const root = siteRoot(page);
  const toc = rendered.headings.filter((heading) => heading.level === 2 || heading.level === 3);
  const topLinks = TOP_LINKS.map((slug) => PAGES.find((candidate) => candidate.slug === slug))
    .map(
      (target) =>
        `<li><a href="${docsRoot(page) + pageFile(target)}"${target === page ? ' aria-current="page"' : ""}>${escapeHtml(target.slug === "" ? "Docs" : target.label)}</a></li>`,
    )
    .join("\n");
  const nav = navHtml(page);
  const pager =
    `<nav class="pager" aria-label="Previous and next page">` +
    (previous
      ? `<a rel="prev" href="${docsRoot(page) + pageFile(previous)}"><span class="folio">Previous</span>${escapeHtml(previous.label)}</a>`
      : "<span></span>") +
    (next ? `<a rel="next" href="${docsRoot(page) + pageFile(next)}"><span class="folio">Next</span>${escapeHtml(next.label)}</a>` : "<span></span>") +
    `</nav>`;
  const description = descriptionOf(rendered.html);
  return `<!doctype html>
<!-- Generated by scripts/site/build.mjs from docs/sdk/${page.file}. Edit the Markdown, not this file. -->
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta name="theme-color" content="#0b1118" />
    <title>${escapeHtml(page.slug === "" ? "MuxPay SDK documentation" : `${title} · MuxPay SDK`)}</title>
    <meta name="description" content="${description}" />
    <meta property="og:type" content="article" />
    <meta property="og:title" content="${escapeHtml(title)} · MuxPay SDK" />
    <meta property="og:description" content="${description}" />
    <link rel="icon" href="${root}favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${root}styles.css" />
    <link rel="stylesheet" href="${root}docs.css" />
  </head>
  <body class="docs">
    <a class="skip" href="#content">Skip to the content</a>

    <header class="masthead">
      <div class="wrap masthead-row">
        <a class="brand" href="${root}index.html" aria-label="MuxPay, back to the home page">
          <svg class="glyph" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
            <rect x="0.5" y="0.5" width="31" height="31" fill="#141b22" stroke="#2c343c" />
            <path d="M8 7l8 9M24 7l-8 9" stroke="#f0f0f0" stroke-width="2.4" fill="none" />
            <path d="M16 6v20" stroke="#f0f0f0" stroke-width="2.4" />
            <path d="M16 6v10" stroke="#68b4d4" stroke-width="2.4" />
          </svg>
          <span class="brand-name">MuxPay</span>
          <span class="brand-sub">SDK docs</span>
        </a>
        <nav aria-label="Sections">
          <ul class="nav">
${topLinks}
            <li><span class="pill">v${escapeHtml(version)}</span></li>
            <li>
              <a class="nav-source" href="${REPO}">Source</a>
            </li>
          </ul>
        </nav>
      </div>
    </header>

    <div class="docs-shell">
      <details class="docs-menu">
        <summary>Documentation menu</summary>
        <nav aria-label="Documentation, menu">
${nav}
        </nav>
      </details>

      <nav class="docs-nav" aria-label="Documentation">
${nav}
      </nav>

      <main id="content" class="docs-main">
        <article class="doc">
          <p class="folio">${escapeHtml(page.group)}</p>
${rendered.html}
          <footer class="doc-foot">
            <p><a href="${REPO}/blob/${BRANCH}/docs/sdk/${page.file}">Edit this page on GitHub</a>. The pages are generated from the Markdown in <code>docs/sdk</code>.</p>
${pager}
          </footer>
        </article>
      </main>

      <aside class="docs-toc" aria-label="On this page">
        <p class="folio">On this page</p>
        <ul>
${toc.map((heading) => `<li class="toc-${heading.level}"><a href="#${heading.id}">${escapeHtml(heading.text)}</a></li>`).join("\n")}
        </ul>
      </aside>
    </div>

    <footer class="foot">
      <div class="wrap foot-row">
        <p>MuxPay. A hackathon MVP for Stellar Hacks: Full Orbit. Not an official Stellar product.</p>
        <p>
          <a href="${REPO}/blob/${BRANCH}/LICENSE">Apache-2.0</a> ·
          <a href="${REPO}/blob/${BRANCH}/SECURITY.md">Security</a> ·
          <a href="${REPO}/blob/${BRANCH}/CHANGELOG.md">Changelog</a>
        </p>
      </div>
    </footer>
  </body>
</html>
`;
}

/** Renders every page. Returns a Map of path (relative to apps/landing/docs) to the file's text. */
export function buildSite() {
  const version = sdkVersion();
  const links = [];
  const rendered = new Map();
  for (const page of PAGES) {
    const source = readFileSync(join(SOURCE_DIR, page.file), "utf8");
    rendered.set(page, renderMarkdown(source, { mapLink: makeLinkMapper(page, links) }));
  }
  for (const link of links) {
    if (link.anchor && !rendered.get(link.to).headings.some((heading) => heading.id === link.anchor)) {
      throw new Error(`${link.from}: the link to ${link.to.file}#${link.anchor} points at a heading that does not exist`);
    }
  }
  const files = new Map();
  for (const page of PAGES) files.set(pageFile(page), layout(page, rendered.get(page), version));
  return files;
}

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(full) : [relative(OUT_DIR, full).split("\\").join("/")];
  });
}

function main() {
  const check = process.argv.includes("--check");
  const files = buildSite();
  if (check) {
    const problems = [];
    for (const [path, text] of files) {
      const full = join(OUT_DIR, path);
      if (!existsSync(full)) problems.push(`missing: apps/landing/docs/${path}`);
      else if (readFileSync(full, "utf8") !== text) problems.push(`out of date: apps/landing/docs/${path}`);
    }
    for (const path of listFiles(OUT_DIR)) if (!files.has(path)) problems.push(`not generated by any page: apps/landing/docs/${path}`);
    if (problems.length > 0) {
      console.error(`docs site: ${problems.length} problem(s)\n  - ${problems.join("\n  - ")}\nRun: node scripts/site/build.mjs`);
      process.exit(1);
    }
    console.log(`docs site: ok (${files.size} pages match docs/sdk)`);
    return;
  }
  for (const [path, text] of files) {
    const full = join(OUT_DIR, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  console.log(`docs site: wrote ${files.size} pages to apps/landing/docs`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
