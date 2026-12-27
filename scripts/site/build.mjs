#!/usr/bin/env node
// Builds the SDK documentation site, in English and in Portuguese, into apps/landing (plain HTML, no script, the same look
// as the landing page), so the landing page and the documentation are one static site:
//
//   docs/sdk/*.md           -> apps/landing/docs/**/index.html            (English)
//   docs/sdk/pt-br/*.md     -> apps/landing/pt-br/docs/**/index.html      (Portuguese)
//
//   node scripts/site/build.mjs           write the pages
//   node scripts/site/build.mjs --check   write nothing; exit 1 if a page on disk is not what the Markdown makes today
//
// The Markdown stays the source of truth: it reads on GitHub too. The generated pages are committed, so the site needs no
// build step on the host, and --check (run by CI) keeps them in step. Every English page has a Portuguese twin with the same
// file name, and the build stops if one is missing. The Portuguese is written, not machine-translated: it keeps the same
// headings, tables and code in the same order, and says things the way a Brazilian developer would.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeHtml, renderMarkdown } from "./markdown.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SITE_DIR = join(ROOT, "apps", "landing");
const REPO = "https://github.com/Astreus-J/muxpay";
const BRANCH = "develop";

/** What differs between the two languages: where the Markdown is, where the pages go, and the words around the content. */
export const LANGUAGES = {
  en: {
    htmlLang: "en",
    sourceDir: join(ROOT, "docs", "sdk"),
    sourceRel: "docs/sdk",
    outPrefix: "docs",
    landing: "index.html",
    ui: {
      skip: "Skip to the content",
      brandLabel: "MuxPay, back to the home page",
      brandSub: "SDK docs",
      sections: "Sections",
      docs: "Docs",
      source: "Source",
      menu: "Documentation menu",
      menuNav: "Documentation, menu",
      nav: "Documentation",
      onThisPage: "On this page",
      pager: "Previous and next page",
      previous: "Previous",
      next: "Next",
      anchor: "Link to this section",
      overviewTitle: "MuxPay SDK documentation",
      titleSuffix: "MuxPay SDK",
      switchTo: "Ler esta página em português",
      edit: "Edit this page on GitHub",
      generated: "The pages are generated from the Markdown in",
      footLine: "MuxPay. A hackathon MVP for Stellar Hacks: Full Orbit. Not an official Stellar product.",
      security: "Security",
    },
    groups: { start: "Start", reference: "Reference", guides: "Guides" },
  },
  pt: {
    htmlLang: "pt-BR",
    sourceDir: join(ROOT, "docs", "sdk", "pt-br"),
    sourceRel: "docs/sdk/pt-br",
    outPrefix: "pt-br/docs",
    landing: "pt-br/index.html",
    ui: {
      skip: "Pular para o conteúdo",
      brandLabel: "MuxPay, voltar para a página inicial",
      brandSub: "Docs do SDK",
      sections: "Seções",
      docs: "Docs",
      source: "Código",
      menu: "Menu da documentação",
      menuNav: "Documentação, menu",
      nav: "Documentação",
      onThisPage: "Nesta página",
      pager: "Página anterior e próxima",
      previous: "Anterior",
      next: "Próxima",
      anchor: "Link para esta seção",
      overviewTitle: "Documentação do SDK do MuxPay",
      titleSuffix: "SDK do MuxPay",
      switchTo: "Read this page in English",
      edit: "Editar esta página no GitHub",
      generated: "As páginas são geradas do Markdown em",
      footLine: "MuxPay. Um MVP de hackathon para o Stellar Hacks: Full Orbit. Não é um produto oficial da Stellar.",
      security: "Segurança",
    },
    groups: { start: "Primeiros passos", reference: "Referência", guides: "Guias" },
  },
};

/** Reading order and the sidebar: file, group and the label in each language. The first page is the overview. */
const PAGE_DEFS = [
  ["README.md", "start", { en: "Overview", pt: "Visão geral" }],
  ["quickstart.md", "start", { en: "Quickstart", pt: "Quickstart" }],
  ["configuration.md", "start", { en: "Configuration", pt: "Configuração" }],
  ["api-reference.md", "reference", { en: "API reference", pt: "Referência da API" }],
  ["errors.md", "reference", { en: "Errors", pt: "Erros" }],
  ["webhooks.md", "reference", { en: "Webhooks", pt: "Webhooks" }],
  ["stellar.md", "reference", { en: "Sender helper", pt: "Helper de envio" }],
  ["recipes.md", "guides", { en: "Recipes", pt: "Receitas" }],
  ["examples.md", "guides", { en: "Examples", pt: "Exemplos" }],
  ["troubleshooting.md", "guides", { en: "Troubleshooting", pt: "Solução de problemas" }],
  ["contributing.md", "guides", { en: "Contributing", pt: "Contribuindo" }],
];

const TOP_LINKS = ["", "quickstart", "api-reference", "recipes"];

const slugOf = (file) => (file === "README.md" ? "" : file.replace(/\.md$/, ""));

/** The pages of one language, in order. */
export function pagesOf(lang) {
  return PAGE_DEFS.map(([file, group, labels]) => ({ file, group, label: labels[lang], slug: slugOf(file), lang }));
}

const pageFile = (page) => (page.slug === "" ? "index.html" : `${page.slug}/index.html`);
/** The path of a page's file, from apps/landing. */
const outPath = (page) => `${LANGUAGES[page.lang].outPrefix}/${pageFile(page)}`;

/** The prefix that takes a page back up to apps/landing, and the one that reaches a sibling page's folder. */
const siteRoot = (page) => "../".repeat(LANGUAGES[page.lang].outPrefix.split("/").length + (page.slug === "" ? 0 : 1));
const docsRoot = (page) => (page.slug === "" ? "" : "../");

function sdkVersion() {
  return JSON.parse(readFileSync(join(ROOT, "packages", "sdk", "package.json"), "utf8")).version;
}

function makeLinkMapper(page, pages, links) {
  const { sourceDir, sourceRel } = LANGUAGES[page.lang];
  return (href) => {
    if (/^(https?:|mailto:)/.test(href)) return href;
    if (href.startsWith("#")) return href;
    const [pathPart, anchor] = href.split("#");
    const absolute = resolve(sourceDir, pathPart);
    const target = pages.find((candidate) => resolve(sourceDir, candidate.file) === absolute);
    if (target) {
      links.push({ from: `${sourceRel}/${page.file}`, to: target, anchor });
      return docsRoot(page) + pageFile(target) + (anchor ? `#${anchor}` : "");
    }
    if (!existsSync(absolute)) throw new Error(`${sourceRel}/${page.file}: the link ${href} points at a file that does not exist`);
    const repoPath = posix.normalize(relative(ROOT, absolute).split("\\").join("/"));
    const kind = statSync(absolute).isDirectory() ? "tree" : "blob";
    return `${REPO}/${kind}/${BRANCH}/${repoPath}${anchor ? `#${anchor}` : ""}`;
  };
}

function navHtml(current, pages) {
  const { groups } = LANGUAGES[current.lang];
  return [...new Set(pages.map((page) => page.group))]
    .map((group) => {
      const items = pages
        .filter((page) => page.group === group)
        .map(
          (page) => `<li><a href="${docsRoot(current) + pageFile(page)}"${page === current ? ' aria-current="page"' : ""}>${escapeHtml(page.label)}</a></li>`,
        )
        .join("\n");
      return `<p class="folio">${escapeHtml(groups[group])}</p>\n<ul>\n${items}\n</ul>`;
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

function layout(page, pages, rendered, version) {
  const language = LANGUAGES[page.lang];
  const { ui } = language;
  const otherLanguage = LANGUAGES[page.lang === "en" ? "pt" : "en"];
  const index = pages.indexOf(page);
  const title = rendered.headings.find((heading) => heading.level === 1)?.text ?? page.label;
  const previous = pages[index - 1];
  const next = pages[index + 1];
  const root = siteRoot(page);
  const toc = rendered.headings.filter((heading) => heading.level === 2 || heading.level === 3);
  const topLinks = TOP_LINKS.map((slug) => pages.find((candidate) => candidate.slug === slug))
    .map(
      (target) =>
        `<li><a href="${docsRoot(page) + pageFile(target)}"${target === page ? ' aria-current="page"' : ""}>${escapeHtml(target.slug === "" ? ui.docs : target.label)}</a></li>`,
    )
    .join("\n");
  const nav = navHtml(page, pages);
  const twin = `${root}${otherLanguage.outPrefix}/${pageFile(page)}`;
  const pager =
    `<nav class="pager" aria-label="${escapeHtml(ui.pager)}">` +
    (previous
      ? `<a rel="prev" href="${docsRoot(page) + pageFile(previous)}"><span class="folio">${escapeHtml(ui.previous)}</span>${escapeHtml(previous.label)}</a>`
      : "<span></span>") +
    (next
      ? `<a rel="next" href="${docsRoot(page) + pageFile(next)}"><span class="folio">${escapeHtml(ui.next)}</span>${escapeHtml(next.label)}</a>`
      : "<span></span>") +
    `</nav>`;
  const description = escapeHtml(descriptionOf(rendered.html));
  const pageTitle = page.slug === "" ? ui.overviewTitle : `${title} · ${ui.titleSuffix}`;
  const current = page.lang === "en" ? { code: "EN", label: "English" } : { code: "PT", label: "Português" };
  const other = page.lang === "en" ? { code: "PT", lang: "pt-BR" } : { code: "EN", lang: "en" };
  return `<!doctype html>
<!-- Generated by scripts/site/build.mjs from ${language.sourceRel}/${page.file}. Edit the Markdown, not this file. -->
<html lang="${language.htmlLang}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta name="theme-color" content="#0b1118" />
    <title>${escapeHtml(pageTitle)}</title>
    <meta name="description" content="${description}" />
    <meta property="og:type" content="article" />
    <meta property="og:title" content="${escapeHtml(title)} · ${escapeHtml(ui.titleSuffix)}" />
    <meta property="og:description" content="${description}" />
    <link rel="alternate" hreflang="${otherLanguage.htmlLang}" href="${twin}" />
    <link rel="icon" href="${root}favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${root}styles.css" />
    <link rel="stylesheet" href="${root}docs.css" />
  </head>
  <body class="docs">
    <a class="skip" href="#content">${escapeHtml(ui.skip)}</a>

    <header class="masthead">
      <div class="wrap masthead-row">
        <a class="brand" href="${root}${language.landing}" aria-label="${escapeHtml(ui.brandLabel)}">
          <svg class="glyph" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
            <rect x="0.5" y="0.5" width="31" height="31" fill="#141b22" stroke="#2c343c" />
            <path d="M8 7l8 9M24 7l-8 9" stroke="#f0f0f0" stroke-width="2.4" fill="none" />
            <path d="M16 6v20" stroke="#f0f0f0" stroke-width="2.4" />
            <path d="M16 6v10" stroke="#68b4d4" stroke-width="2.4" />
          </svg>
          <span class="brand-name">MuxPay</span>
          <span class="brand-sub">${escapeHtml(ui.brandSub)}</span>
        </a>
        <nav aria-label="${escapeHtml(ui.sections)}">
          <ul class="nav">
${topLinks}
            <li><span class="pill">v${escapeHtml(version)}</span></li>
            <li class="nav-lang">
              <span aria-current="true" aria-label="${current.label}">${current.code}</span>
              <a lang="${other.lang}" hreflang="${other.lang}" href="${twin}" aria-label="${escapeHtml(ui.switchTo)}" title="${escapeHtml(ui.switchTo)}">${other.code}</a>
            </li>
            <li>
              <a class="nav-source" href="${REPO}">${escapeHtml(ui.source)}</a>
            </li>
          </ul>
        </nav>
      </div>
    </header>

    <div class="docs-shell">
      <details class="docs-menu">
        <summary>${escapeHtml(ui.menu)}</summary>
        <nav aria-label="${escapeHtml(ui.menuNav)}">
${nav}
        </nav>
      </details>

      <nav class="docs-nav" aria-label="${escapeHtml(ui.nav)}">
${nav}
      </nav>

      <main id="content" class="docs-main">
        <article class="doc">
          <p class="folio">${escapeHtml(language.groups[page.group])}</p>
${rendered.html}
          <footer class="doc-foot">
            <p><a href="${REPO}/blob/${BRANCH}/${language.sourceRel}/${page.file}">${escapeHtml(ui.edit)}</a>. ${escapeHtml(ui.generated)} <code>${language.sourceRel}</code>.</p>
${pager}
          </footer>
        </article>
      </main>

      <aside class="docs-toc" aria-label="${escapeHtml(ui.onThisPage)}">
        <p class="folio">${escapeHtml(ui.onThisPage)}</p>
        <ul>
${toc.map((heading) => `<li class="toc-${heading.level}"><a href="#${heading.id}">${escapeHtml(heading.text)}</a></li>`).join("\n")}
        </ul>
      </aside>
    </div>

    <footer class="foot">
      <div class="wrap foot-row">
        <p>${escapeHtml(ui.footLine)}</p>
        <p>
          <a href="${REPO}/blob/${BRANCH}/LICENSE">Apache-2.0</a> ·
          <a href="${REPO}/blob/${BRANCH}/SECURITY.md">${escapeHtml(ui.security)}</a> ·
          <a href="${REPO}/blob/${BRANCH}/CHANGELOG.md">Changelog</a>
        </p>
      </div>
    </footer>
  </body>
</html>
`;
}

/** Renders every page of both languages. Returns a Map of path (relative to apps/landing) to the file's text. */
export function buildSite() {
  const version = sdkVersion();
  const files = new Map();
  for (const lang of Object.keys(LANGUAGES)) {
    const pages = pagesOf(lang);
    const links = [];
    const rendered = new Map();
    for (const page of pages) {
      const source = join(LANGUAGES[lang].sourceDir, page.file);
      if (!existsSync(source)) throw new Error(`${LANGUAGES[lang].sourceRel}/${page.file} is missing: every page needs both languages`);
      rendered.set(page, renderMarkdown(readFileSync(source, "utf8"), { mapLink: makeLinkMapper(page, pages, links), anchorLabel: LANGUAGES[lang].ui.anchor }));
    }
    for (const link of links) {
      if (link.anchor && !rendered.get(link.to).headings.some((heading) => heading.id === link.anchor)) {
        throw new Error(`${link.from}: the link to ${link.to.file}#${link.anchor} points at a heading that does not exist`);
      }
    }
    for (const page of pages) files.set(outPath(page), layout(page, pages, rendered.get(page), version));
  }
  return files;
}

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(full) : [relative(SITE_DIR, full).split("\\").join("/")];
  });
}

const generatedFiles = () => Object.values(LANGUAGES).flatMap((language) => listFiles(join(SITE_DIR, ...language.outPrefix.split("/"))));

function main() {
  const check = process.argv.includes("--check");
  const files = buildSite();
  if (check) {
    const problems = [];
    for (const [path, text] of files) {
      const full = join(SITE_DIR, path);
      if (!existsSync(full)) problems.push(`missing: apps/landing/${path}`);
      else if (readFileSync(full, "utf8") !== text) problems.push(`out of date: apps/landing/${path}`);
    }
    for (const path of generatedFiles()) if (!files.has(path)) problems.push(`not generated by any page: apps/landing/${path}`);
    if (problems.length > 0) {
      console.error(`docs site: ${problems.length} problem(s)\n  - ${problems.join("\n  - ")}\nRun: node scripts/site/build.mjs`);
      process.exit(1);
    }
    console.log(`docs site: ok (${files.size} pages match docs/sdk and docs/sdk/pt-br)`);
    return;
  }
  for (const [path, text] of files) {
    const full = join(SITE_DIR, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  console.log(`docs site: wrote ${files.size} pages to apps/landing/docs and apps/landing/pt-br/docs`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
