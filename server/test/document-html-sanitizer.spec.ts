import { describe, expect, it } from "vitest";
import {
  isSafeImageUrl,
  isSafeUploadedImageUrl,
  sanitizeDocumentHtml,
  sanitizeSvgMarkup,
  sanitizeVektorDocumentPreviewHtml,
} from "#utils/html.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";

function htmlBlock(payload: string): string {
  return `<vektor-block data-block="html" data-props="${encodeURIComponent(JSON.stringify({ html: payload }))}"></vektor-block>`;
}

function htmlBlockPayload(html: string): string {
  const encoded = /data-props="([^"]*)"/.exec(html)?.[1] ?? "";
  return JSON.parse(decodeURIComponent(encoded)).html;
}

describe("sanitizeDocumentHtml", () => {
  it("removes the event handlers a script-only strip left behind", () => {
    const html = sanitizeDocumentHtml(
      '<p>x</p><img src="x" onerror="window.__img=1"><svg onload="window.__svg=1"><circle r="5"/></svg><p ONMOUSEOVER="alert(1)">y</p>',
    );

    expect(html).toContain("<p>x</p>");
    expect(html).toContain('<img src="x">');
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onload");
    expect(html.toLowerCase()).not.toContain("onmouseover");
  });

  it("drops script, iframe, object, form and math subtrees", () => {
    const html = sanitizeDocumentHtml(
      "<script>window.__scr=1</script>" +
        '<iframe src="javascript:alert(1)"></iframe>' +
        '<object data="x"></object>' +
        '<form action="//evil"><input name="a"></form>' +
        "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></math>" +
        "<p>survives</p>",
    );

    expect(html).toBe("<p>survives</p>");
  });

  it("drops javascript: URLs and keeps the links a document stores", () => {
    const html = sanitizeDocumentHtml(
      '<p><a href="javascript:alert(1)">bad</a>' +
        '<a href="/docs" target="_blank" rel="noopener noreferrer nofollow">good</a></p>',
    );

    expect(html).toContain("<a>bad</a>");
    expect(html).toContain(
      '<a href="/docs" target="_blank" rel="noopener noreferrer nofollow">good</a>',
    );
    expect(html).not.toContain("javascript:");
  });

  it("rejects a javascript: URL hidden behind character references", () => {
    const payloads = [
      "&#106;avascript:alert(1)",
      "&#106avascript:alert(1)",
      "java&NewLine;script:alert(1)",
      "java&Tab;script:alert(1)",
      "javascript&colon;alert(1)",
      "&#x6a;avascript:alert(1)",
    ];

    for (const payload of payloads) {
      expect(sanitizeDocumentHtml(`<a href="${payload}">x</a>`)).toBe("<a>x</a>");
      expect(sanitizeVektorDocumentPreviewHtml(`<a href="${payload}">x</a>`)).toBe(
        "<a>x</a>",
      );
    }
  });

  it("keeps the relative URLs and query strings a document links to", () => {
    const links = [
      "/docs/page",
      "/search?a=1&amp;b=2",
      "https://example.com/p?a=1&amp;b=2#frag",
      "mailto:a@b.c",
      "tel:+49123",
      "#section",
      "../up/one",
      "?query=only",
      "/a/b:c",
    ];

    for (const href of links) {
      expect(sanitizeDocumentHtml(`<a href="${href}">x</a>`)).toBe(
        `<a href="${href}">x</a>`,
      );
    }
  });

  it("drops an attribute whose name a browser reads differently than the parser", () => {
    const html = sanitizeDocumentHtml('<img/src="x"/onerror="alert(1)">');

    expect(html).toBe("<img>");
  });

  it("drops comments, including the abruptly-closed kind that hides markup", () => {
    const html = sanitizeDocumentHtml("<!--><img src=x onerror=alert(1)> -->");

    expect(html).not.toContain("onerror");
    expect(html).not.toContain("<img");
  });

  it("drops style declarations that load a resource, keeping the rest", () => {
    const html = sanitizeDocumentHtml(
      '<p style="background:url(https://evil.example/track.png);text-align:right">t</p>',
    );

    expect(html).toBe('<p style="text-align:right;">t</p>');
  });

  it("drops a url() written with character references", () => {
    for (const declaration of [
      "background-image:&#117;rl(//evil.example/x.png)",
      "background-image:url&#40;//evil.example/y.png)",
      "background-image:&#x75;rl(//evil.example/z.png)",
    ]) {
      const html = sanitizeDocumentHtml(`<p style="${declaration}">t</p>`);

      expect(html).toBe("<p>t</p>");
    }
  });

  it("keeps a declaration whose quoted value contains a semicolon", () => {
    const html = sanitizeDocumentHtml(
      '<p style="background:url(x);font-family:&quot;A;B&quot;">t</p>',
    );

    expect(html).toBe('<p style="font-family:&quot;A;B&quot;;">t</p>');
  });

  it("stops at a nesting depth that would overflow the stack", () => {
    const deep = `${"<div>".repeat(50_000)}x${"</div>".repeat(50_000)}`;

    expect(() => sanitizeDocumentHtml(deep)).not.toThrow();
    expect(sanitizeDocumentHtml("<div><p>shallow</p></div>")).toBe(
      "<div><p>shallow</p></div>",
    );
  });

  it("sanitizes an html block's payload, which is re-rendered as markup", () => {
    const html = sanitizeDocumentHtml(
      htmlBlock(
        '<img src=x onerror="window.__hbxss++"><script>window.__hbscript=1</script>' +
          '<section class="dashboard" style="color: red"><p>Dashboard</p></section>',
      ),
    );

    const payload = htmlBlockPayload(html);
    expect(payload).not.toContain("onerror");
    expect(payload).not.toContain("<script");
    expect(payload).toContain(
      '<section class="dashboard" style="color: red"><p>Dashboard</p></section>',
    );
    expect(html).toContain('data-block="html"');
  });

  it("treats a block without a type as an html block", () => {
    const html = sanitizeDocumentHtml(
      `<vektor-block data-props="${encodeURIComponent(JSON.stringify({ html: "<img src=x onerror=alert(1)>" }))}"></vektor-block>`,
    );

    expect(html).not.toContain("onerror");
    expect(htmlBlockPayload(html)).toBe('<img src="x">');
  });

  it("keeps an extension block's props as they are", () => {
    const block = `<vektor-block data-block="acme.quote" data-props="${encodeURIComponent(JSON.stringify({ text: "<img src=x onerror=alert(1)>" }))}"></vektor-block>`;

    expect(sanitizeDocumentHtml(block)).toBe(block);
  });

  it("stops recursing into html blocks nested inside html blocks", () => {
    let payload = "<p>deep</p>";
    for (let level = 0; level < 8; level++) payload = htmlBlock(payload);

    expect(() => sanitizeDocumentHtml(payload)).not.toThrow();
  });

  it("leaves the markup the editor writes byte-identical", () => {
    const documents = [
      '<p style="text-align: right;">t</p>',
      "<p>a &amp; b &nbsp; c</p>",
      '<pre><code class="language-js">&lt;div&gt;</code></pre>',
      "<p>first</p>\n<p>second</p>",
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label contenteditable="false"><input type="checkbox" checked></label><div><p>buy milk</p></div></li></ul>',
      '<table style="width: 200px"><colgroup><col style="width: 200px"></colgroup><tbody><tr><td colspan="2" style="background-color: #fff"><p>1</p></td></tr></tbody></table>',
      '<user-mention email="a@b.c" contenteditable="false">@a</user-mention>',
      '<div data-type="column-layout" data-columns="2"><div data-type="column-item"><p>a</p></div></div>',
      '<p><img src="/api/v1/spaces/space_1/files/file_1" alt="a" width="200"></p>',
    ];

    for (const document of documents) {
      expect(sanitizeDocumentHtml(document)).toBe(document);
    }
  });

  it("is idempotent", () => {
    const once = sanitizeDocumentHtml(
      '<p title="a &amp; b">x</p><img src=x onerror=alert(1)>' + htmlBlock("<p>in</p>"),
    );

    expect(sanitizeDocumentHtml(once)).toBe(once);
  });
});

describe("sanitizeSvgMarkup", () => {
  it("removes the handler a stored space logo can carry", () => {
    const svg = sanitizeSvgMarkup(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">' +
        '<image href="x" onerror="window.__xss_fired=1" /></svg>',
    );

    expect(svg).not.toContain("onerror");
    expect(svg).not.toContain('href="x"');
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it("drops script, foreignObject, style and the animation elements", () => {
    const svg = sanitizeSvgMarkup(
      "<svg><script>alert(1)</script>" +
        "<foreignObject><body><img src=x onerror=1></body></foreignObject>" +
        "<style>@import url(//evil)</style>" +
        '<set attributeName="onload" to="alert(1)"/>' +
        '<rect width="10" height="10"/></svg>',
    );

    expect(svg).toBe('<svg><rect width="10" height="10"></rect></svg>');
  });

  it("keeps internal references and drops external ones", () => {
    const svg = sanitizeSvgMarkup(
      '<svg><clipPath id="a"><path d="M0 0"/></clipPath>' +
        '<use xlink:href="#a"/><use href="https://evil.example/x.svg#a"/></svg>',
    );

    expect(svg).toContain('xlink:href="#a"');
    expect(svg).not.toContain("evil.example");
  });

  it("keeps the drawing vocabulary a logo needs", () => {
    const svg = sanitizeSvgMarkup(
      '<svg viewBox="0 0 24 24"><linearGradient id="g"><stop offset="0" stop-color="#fff"/>' +
        '</linearGradient><path d="M0 0h24v24H0z" fill="url(#g)"/></svg>',
    );

    expect(svg).toContain('d="M0 0h24v24H0z"');
    expect(svg).toContain('fill="url(#g)"');
    expect(svg).toContain('stop-color="#fff"');
  });

  it("returns nothing for a value that is not an SVG document", () => {
    expect(sanitizeSvgMarkup("<img src=x onerror=alert(1)>")).toBe("");
    expect(sanitizeSvgMarkup("https://example.com/logo.png")).toBe("");
    expect(sanitizeSvgMarkup("")).toBe("");
  });
});

describe("isSafeImageUrl", () => {
  it("accepts image sources and refuses script and inline markup", () => {
    expect(isSafeImageUrl("https://example.com/a.png")).toBe(true);
    expect(isSafeImageUrl("/api/v1/spaces/space_1/files/file_1")).toBe(true);
    expect(isSafeImageUrl("data:image/png;base64,AAA")).toBe(true);

    expect(isSafeImageUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeImageUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeImageUrl("data:image/svg+xml,<svg onload=alert(1)>")).toBe(false);
    expect(isSafeImageUrl("java\nscript:alert(1)")).toBe(false);
    expect(isSafeImageUrl("&#106avascript:alert(1)")).toBe(false);
    expect(isSafeImageUrl("javascript&colon;alert(1)")).toBe(false);
  });

  it("allows SVG data URIs only for uploaded logos and icons", () => {
    const svg = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    expect(isSafeImageUrl(svg)).toBe(false);
    expect(isSafeUploadedImageUrl(svg)).toBe(true);
  });
});

describe("sanitizeVektorDocumentPreviewHtml", () => {
  it("removes executable markup from remote document previews", () => {
    const html = sanitizeVektorDocumentPreviewHtml(`
      <h1 onclick="alert(1)">Title</h1>
      <p style="background:url(https://evil.example)">Safe <strong>text</strong></p>
      <a href="javascript:alert(1)" target="_blank">bad link</a>
      <a href="https://example.com/page">good link</a>
      <img src="https://example.com/image.png" onerror="alert(1)" width="200">
      <script>alert(1)</script>
      <iframe src="https://evil.example"></iframe>
    `);

    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>text</strong>");
    expect(html).toContain("<a>bad link</a>");
    expect(html).toContain(
      '<a href="https://example.com/page" rel="noopener noreferrer">good link</a>',
    );
    expect(html).toContain('<img src="https://example.com/image.png" width="200">');
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
  });
});

describe("renderMessageMarkdown", () => {
  it("drops executable markup a comment or chat message carries", () => {
    const html = renderMessageMarkdown(
      [
        "<img src=x onerror=alert(1)>",
        "<iframe src='https://evil.example'></iframe>",
        "<script>alert(1)</script>",
        "[bad](javascript:alert(1))",
        "<div onclick='alert(1)'>text</div>",
      ].join("\n\n"),
    );

    expect(html).not.toContain("<img");
    expect(html).not.toContain("<div");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<script");
    expect(html).not.toContain('href="javascript:');
  });

  it("keeps the markdown vocabulary messages are written in", () => {
    const html = renderMessageMarkdown(
      "# Title\n\n**bold** and `code` and [link](https://example.com)\n\n- [x] done\n\n| a | b |\n| - | - |\n| 1 | 2 |",
    );

    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">link</a>',
    );
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<table>");
  });

  it("keeps mentions and rejects a mention pointing somewhere else", () => {
    expect(renderMessageMarkdown("[@Ada](mention:ada%40example.com)")).toContain(
      '<user-mention email="ada@example.com">@Ada</user-mention>',
    );

    const document = renderMessageMarkdown("[@Spec](doc:abc123)");
    expect(document).toContain('data-document-id="abc123"');
    expect(document).toContain('data-href="doc:abc123"');

    expect(renderMessageMarkdown("[x](vbscript:msgbox(1))")).not.toContain("vbscript");
  });
});
