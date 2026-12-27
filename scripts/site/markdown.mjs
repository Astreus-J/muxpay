// A small Markdown renderer for the SDK documentation site (scripts/site/build.mjs). It handles exactly what docs/sdk
// uses: headings, paragraphs, fenced code, tables, lists (nested blocks and fenced code inside items), one-level
// blockquotes, rules, and inline code, bold, italic and links. It has no dependencies, and it throws on a link it cannot
// resolve, so a broken link stops the build instead of reaching the page.

const FENCE = /^ {0,3}(```|~~~)\s*([\w-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^( {0,3})([-*]|\d+[.)])( +)(.*)$/;
const RULE = /^ {0,3}([-*_])( *\1){2,} *$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** The anchor GitHub gives a heading, the same one scripts/check_docs.py checks: markup dropped, lower case, no punctuation. */
export function slugify(heading) {
  const text = heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]|<[^>]*>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, "");
  return text.replaceAll(" ", "-");
}

// ---- Syntax colours: enough for the TypeScript, JSON and shell in the docs, with no library. ----

const KEYWORDS = new Set(
  (
    "const let var function return if else for while of in await async import export from as new class extends implements interface type " +
    "enum try catch finally throw typeof instanceof void null undefined true false this switch case break continue default readonly public " +
    "private static satisfies declare namespace yield delete"
  ).split(" "),
);

const TS_TOKENS =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(\d[\d_]*(?:\.\d+)?n?)\b|\b([A-Za-z_$][\w$]*)\b/g;
const JSON_TOKENS = /("(?:[^"\\\n]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
const SHELL_TOKENS = /(#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'[^'\n]*')|(\$[A-Za-z_{][\w}]*)|((?:^|\s)--?[A-Za-z][\w-]*)/g;

const span = (kind, text) => `<span class="tk-${kind}">${escapeHtml(text)}</span>`;

function paint(code, pattern, render) {
  let out = "";
  let last = 0;
  for (const match of code.matchAll(pattern)) {
    out += escapeHtml(code.slice(last, match.index));
    out += render(match);
    last = match.index + match[0].length;
  }
  return out + escapeHtml(code.slice(last));
}

export function highlight(language, code) {
  if (language === "ts" || language === "js" || language === "typescript" || language === "javascript" || language === "mjs") {
    return paint(code, TS_TOKENS, (m) => {
      if (m[1] !== undefined) return span("c", m[0]);
      if (m[2] !== undefined) return span("s", m[0]);
      if (m[3] !== undefined) return span("n", m[0]);
      if (KEYWORDS.has(m[4])) return span("k", m[0]);
      return escapeHtml(m[0]);
    });
  }
  if (language === "json") {
    return paint(code, JSON_TOKENS, (m) => {
      if (m[1] !== undefined) return span(m[2] === undefined ? "s" : "k", m[1]) + escapeHtml(m[2] ?? "");
      if (m[3] !== undefined) return span("n", m[0]);
      return span("n", m[0]);
    });
  }
  if (language === "bash" || language === "sh" || language === "shell") {
    return paint(code, SHELL_TOKENS, (m) => {
      if (m[1] !== undefined) return span("c", m[0]);
      if (m[2] !== undefined) return span("s", m[0]);
      if (m[3] !== undefined) return span("n", m[0]);
      const lead = m[4].match(/^\s*/)[0];
      return escapeHtml(lead) + span("k", m[4].slice(lead.length));
    });
  }
  return escapeHtml(code);
}

// ---- Inline ----

function inline(text, context) {
  const stash = [];
  const keep = (html) => `\uE000${stash.push(html) - 1}\uE000`;
  let work = text.replace(/`([^`]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const target = context.mapLink(href);
    return keep(`<a href="${escapeHtml(target)}">${emphasis(escapeHtml(label))}</a>`);
  });
  work = emphasis(escapeHtml(work));
  for (let guard = 0; guard < 4 && work.includes("\uE000"); guard += 1) {
    work = work.replace(/\uE000(\d+)\uE000/g, (_, index) => stash[Number(index)]);
  }
  return work;
}

function emphasis(html) {
  return html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, "$1<em>$2</em>");
}

// ---- Blocks ----

function isBlockStart(line) {
  return FENCE.test(line) || HEADING.test(line) || /^\s*>/.test(line) || RULE.test(line) || /^\s*\|/.test(line);
}

function splitRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cell = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === "\\" && trimmed[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function renderBlocks(lines, context) {
  let html = "";
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^ {0,3}${fence[1]}\\s*$`).test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      const language = fence[2] || "text";
      html += `<pre class="code" data-lang="${escapeHtml(language)}"><code>${highlight(language, body.join("\n"))}</code></pre>\n`;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      const id = context.headingId(heading[2]);
      context.headings.push({ level, text: heading[2].replace(/[`*]/g, ""), id });
      const anchor = level >= 2 ? `<a class="anchor" href="#${id}" aria-label="${escapeHtml(context.anchorLabel)}">#</a>` : "";
      html += `<h${level} id="${id}">${inline(heading[2], context)}${anchor}</h${level}>\n`;
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      html += "<hr />\n";
      index += 1;
      continue;
    }

    if (/^\s*\|/.test(line) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1])) {
      const header = splitRow(line);
      index += 2;
      const rows = [];
      while (index < lines.length && /^\s*\|/.test(lines[index])) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      html += '<div class="table-wrap"><table>\n<thead><tr>' + header.map((cell) => `<th>${inline(cell, context)}</th>`).join("") + "</tr></thead>\n<tbody>\n";
      for (const row of rows) html += "<tr>" + row.map((cell) => `<td>${inline(cell, context)}</td>`).join("") + "</tr>\n";
      html += "</tbody></table></div>\n";
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*> ?/, ""));
        index += 1;
      }
      html += `<aside class="callout">${renderBlocks(quote, context)}</aside>\n`;
      continue;
    }

    const item = ITEM.exec(line);
    if (item) {
      const { html: listHtml, next } = renderList(lines, index, context);
      html += listHtml;
      index = next;
      continue;
    }

    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() !== "" && !isBlockStart(lines[index]) && !ITEM.test(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    html += `<p>${inline(paragraph.join(" "), context)}</p>\n`;
  }
  return html;
}

function renderList(lines, start, context) {
  const first = ITEM.exec(lines[start]);
  const ordered = /\d/.test(first[2]);
  const startNumber = ordered ? Number.parseInt(first[2], 10) : 1;
  const items = [];
  let index = start;
  while (index < lines.length) {
    const match = ITEM.exec(lines[index]);
    if (!match || /\d/.test(match[2]) !== ordered || match[1].length !== first[1].length) break;
    const contentIndent = match[1].length + match[2].length + match[3].length;
    const body = [match[4]];
    index += 1;
    while (index < lines.length) {
      const next = lines[index];
      if (next.trim() === "") {
        let peek = index;
        while (peek < lines.length && lines[peek].trim() === "") peek += 1;
        if (peek < lines.length && lines[peek].search(/\S/) >= contentIndent) {
          body.push("");
          index += 1;
          continue;
        }
        break;
      }
      if (next.search(/\S/) >= contentIndent) {
        body.push(next.slice(contentIndent));
        index += 1;
        continue;
      }
      const sibling = ITEM.exec(next);
      if (sibling || isBlockStart(next) || body[body.length - 1] === "") break;
      body.push(next.trim());
      index += 1;
    }
    items.push(body);
    while (index < lines.length && lines[index].trim() === "" && index + 1 < lines.length && ITEM.test(lines[index + 1])) index += 1;
  }
  const tag = ordered ? "ol" : "ul";
  const open = ordered && startNumber !== 1 ? `<ol start="${startNumber}">` : `<${tag}>`;
  let html = open + "\n";
  for (const body of items) {
    const inner = renderBlocks(body, context);
    const single = /^<p>([\s\S]*)<\/p>\n$/.exec(inner);
    html += `<li>${single && !single[1].includes("<p>") ? single[1] : "\n" + inner}</li>\n`;
  }
  return { html: html + `</${tag}>\n`, next: index };
}

/**
 * Renders Markdown to HTML.
 * @param {string} source
 * @param {{ mapLink: (href: string) => string, anchorLabel?: string }} options
 * @returns {{ html: string, headings: { level: number, text: string, id: string }[] }}
 */
export function renderMarkdown(source, options) {
  const seen = new Map();
  const context = {
    mapLink: options.mapLink,
    anchorLabel: options.anchorLabel ?? "Link to this section",
    headings: [],
    headingId(text) {
      const slug = slugify(text);
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      return count === 0 ? slug : `${slug}-${count}`;
    },
  };
  const html = renderBlocks(source.replaceAll("\r\n", "\n").split("\n"), context);
  return { html, headings: context.headings };
}
