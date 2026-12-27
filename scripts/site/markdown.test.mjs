import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "./build.mjs";
import { highlight, renderMarkdown, slugify } from "./markdown.mjs";

const render = (source, mapLink = (href) => href) => renderMarkdown(source, { mapLink });

describe("slugify", () => {
  it("gives the anchors GitHub gives, the ones scripts/check_docs.py checks", () => {
    expect(slugify("Part 1: your own API, a customer, a webhook")).toBe("part-1-your-own-api-a-customer-a-webhook");
    expect(slugify("`buildSacTransfer` and the [sender helper](stellar.md)")).toBe("buildsactransfer-and-the-sender-helper");
    expect(slugify("What the SDK has, and does not")).toBe("what-the-sdk-has-and-does-not");
  });
});

describe("renderMarkdown", () => {
  it("numbers repeated headings the way GitHub does and links each one", () => {
    const { html, headings } = render("# Title\n\n## Same\n\n## Same\n");
    expect(headings.map((heading) => heading.id)).toEqual(["title", "same", "same-1"]);
    expect(html).toContain('<h2 id="same-1">Same<a class="anchor" href="#same-1"');
    expect(html).not.toContain('<h1 id="title">Title<a');
  });

  it("escapes HTML in text and in code, and never in a way that opens a tag", () => {
    const { html } = render("Use `<script>alert(1)</script>` and <b>this</b> & that.\n");
    expect(html).toContain("<code>&lt;script&gt;alert(1)&lt;/script&gt;</code>");
    expect(html).toContain("&lt;b&gt;this&lt;/b&gt; &amp; that.");
    expect(html).not.toContain("<script");
  });

  it("renders bold, italic and links, and hands every link to mapLink", () => {
    const seen = [];
    const { html } = render("A **bold** and *soft* word, a [link](../x.md#y) and a [`code` link](https://example.com).\n", (href) => {
      seen.push(href);
      return `/mapped/${href.length}`;
    });
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>soft</em>");
    expect(html).toContain('<a href="/mapped/9">link</a>');
    expect(html).toContain('<a href="/mapped/19"><code>code</code> link</a>');
    expect(seen).toEqual(["../x.md#y", "https://example.com"]);
  });

  it("lets a broken link stop the build: an error from mapLink is not swallowed", () => {
    expect(() =>
      render("[gone](nowhere.md)\n", () => {
        throw new Error("broken link");
      }),
    ).toThrow("broken link");
  });

  it("renders a table, with an escaped pipe inside a cell", () => {
    const { html } = render("| Name | Type |\n|---|---|\n| `a` | `string \\| undefined` |\n");
    expect(html).toContain("<th>Name</th><th>Type</th>");
    expect(html).toContain("<td><code>string | undefined</code></td>");
    expect(html.match(/<td>/g)).toHaveLength(2);
  });

  it("keeps an ordered list in one piece when its items hold code, and starts where the Markdown starts", () => {
    const { html } = render("1. First\n\n   ```bash\n   npm ci\n   ```\n\n2. Second **step**\n\n3. Third\n");
    expect(html.match(/<ol>/g)).toHaveLength(1);
    expect(html.match(/<li>/g)).toHaveLength(3);
    expect(html).toContain('<pre class="code" data-lang="bash">');
    expect(render("4. Four\n5. Five\n").html).toContain('<ol start="4">');
  });

  it("renders a tight list without paragraphs, and a note as a callout", () => {
    const list = render("- one\n- two with `code`\n").html;
    expect(list).toContain("<li>one</li>");
    expect(list).not.toContain("<p>");
    expect(render("> Careful here.\n").html).toContain('<aside class="callout"><p>Careful here.</p>');
  });

  it("joins the lines of a paragraph and stops at the next block", () => {
    const { html } = render("one\ntwo\n\n---\n\nthree\n");
    expect(html).toContain("<p>one two</p>");
    expect(html).toContain("<hr />");
  });
});

describe("highlight", () => {
  it("colours comments, strings, keywords and numbers in TypeScript, and escapes the rest", () => {
    const html = highlight("ts", 'const a = "x < y"; // note\nawait f(42);');
    expect(html).toContain('<span class="tk-k">const</span>');
    expect(html).toContain('<span class="tk-s">&quot;x &lt; y&quot;</span>');
    expect(html).toContain('<span class="tk-c">// note</span>');
    expect(html).toContain('<span class="tk-n">42</span>');
  });

  it("tells a JSON key from a JSON value", () => {
    const html = highlight("json", '{ "id": "evt_1", "n": 7, "ok": true }');
    expect(html).toContain('<span class="tk-k">&quot;id&quot;</span>:');
    expect(html).toContain('<span class="tk-s">&quot;evt_1&quot;</span>');
    expect(html).toContain('<span class="tk-n">true</span>');
  });

  it("colours shell comments, variables and flags, and leaves an unknown language as plain escaped text", () => {
    expect(highlight("bash", "npm run build -w pkg # done")).toContain('<span class="tk-k">-w</span>');
    expect(highlight("bash", "echo $HOME")).toContain('<span class="tk-n">$HOME</span>');
    expect(highlight("text", "a < b")).toBe("a &lt; b");
  });
});

describe("the documentation site", () => {
  const files = buildSite();
  const slugs = ["api-reference", "configuration", "contributing", "errors", "examples", "quickstart", "recipes", "stellar", "troubleshooting", "webhooks"];

  it("has one page for each Markdown file of docs/sdk and of docs/sdk/pt-br, with one h1 each", () => {
    const expected = ["docs/index.html", "pt-br/docs/index.html", ...slugs.flatMap((slug) => [`docs/${slug}/index.html`, `pt-br/docs/${slug}/index.html`])];
    expect([...files.keys()].sort()).toEqual(expected.sort());
    for (const [path, html] of files) expect(html.match(/<h1 /g), path).toHaveLength(1);
  });

  it("links the pages to each other with files that exist, and the rest of the repository to GitHub", () => {
    expect(files.get("docs/index.html")).toContain('href="quickstart/index.html"');
    expect(files.get("docs/quickstart/index.html")).toContain('href="../configuration/index.html"');
    expect(files.get("docs/quickstart/index.html")).toContain("https://github.com/Astreus-J/muxpay/blob/develop/docs/operations/deployment.md#");
    expect(files.get("pt-br/docs/quickstart/index.html")).toContain("https://github.com/Astreus-J/muxpay/blob/develop/docs/operations/deployment.md#");
  });

  it("gives every page a switch to its twin in the other language, and the right lang", () => {
    for (const slug of ["", ...slugs]) {
      const file = slug === "" ? "index.html" : `${slug}/index.html`;
      const depth = slug === "" ? "../" : "../../";
      const en = files.get(`docs/${file}`);
      const pt = files.get(`pt-br/docs/${file}`);
      expect(en, file).toContain('<html lang="en">');
      expect(pt, file).toContain('<html lang="pt-BR">');
      expect(en, file).toContain(`<a lang="pt-BR" hreflang="pt-BR" href="${depth}pt-br/docs/${file}"`);
      expect(pt.startsWith("<!doctype html>\n<!-- Generated by scripts/site/build.mjs from docs/sdk/pt-br/"), file).toBe(true);
      expect(pt, file).toContain(`<a lang="en" hreflang="en" href="${"../".repeat(depth.length / 3 + 1)}docs/${file}"`);
    }
  });

  it("keeps the same headings, in the same number, in both languages", () => {
    for (const [path, html] of files) {
      if (!path.startsWith("docs/")) continue;
      const twin = files.get(`pt-br/${path}`);
      const count = (text) => text.match(/<h[1-6] /g).length;
      expect(count(twin), path).toBe(count(html));
    }
  });

  it("is what is committed in apps/landing (run: node scripts/site/build.mjs)", () => {
    for (const [path, html] of files) expect(readFileSync(join(import.meta.dirname, "..", "..", "apps", "landing", path), "utf8"), path).toBe(html);
  });
});
