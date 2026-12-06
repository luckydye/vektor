//! Port of `server/src/documents/serialization.ts` (the worker pool is not ported).
//!
//! Pure document (de)serialization primitives: HTML <-> `yrs::Doc` goes through
//! `schema`, driven by the shared spec table.

use super::schema::parse::{code_to_doc, html_to_doc};
use super::schema::render::doc_to_html;
use super::schema::specs::{text_of, DocNode};
use super::schema::y_decode::y_doc_to_doc;
use super::schema::y_encode::doc_to_y_doc;
use crate::error::{Error, Result};
use yrs::updates::decoder::Decode;
use yrs::{Doc, Transact, Update};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CollaborationContentFormat {
    Html,
    SourceCode,
}

fn source_code(doc: &Doc) -> String {
    let tree = y_doc_to_doc(doc);
    let block = tree
        .content
        .as_ref()
        .and_then(|content| content.iter().find(|node| node.ty == "codeBlock"));
    text_of(block)
}

/// Serializes the live doc to HTML with one top-level block per line.
pub fn to_clean_html(doc: &Doc) -> String {
    doc_to_html(&y_doc_to_doc(doc))
}

/// Parses persisted tree content into the shared document structure.
pub fn doc_node_from_content(format: CollaborationContentFormat, content: &str) -> DocNode {
    match format {
        CollaborationContentFormat::SourceCode => code_to_doc(content, "javascript"),
        CollaborationContentFormat::Html => html_to_doc(content),
    }
}

/// Builds a Y doc from persisted HTML or source-code content.
pub fn doc_from_content(format: CollaborationContentFormat, content: &str) -> Doc {
    doc_to_y_doc(&doc_node_from_content(format, content))
}

/// Serializes a Y doc to HTML or source code.
pub fn content_from_doc(format: CollaborationContentFormat, doc: &Doc) -> String {
    match format {
        CollaborationContentFormat::SourceCode => source_code(doc),
        CollaborationContentFormat::Html => to_clean_html(doc),
    }
}

/// Rebuilds a Y doc from an encoded state update (v1).
pub fn doc_from_update(update: &[u8]) -> Result<Doc> {
    let decoded = Update::decode_v1(update).map_err(|e| Error::invalid(format!("bad yjs update: {e}")))?;
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(decoded)
            .map_err(|e| Error::invalid(format!("bad yjs update: {e}")))?;
    }
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use CollaborationContentFormat::{Html, SourceCode};

    const CASES: &[(&str, &str)] = &[
        ("single paragraph", "<p>hello</p>"),
        ("several blocks", "<h1>Title</h1>\n<p>one</p>\n<p>two</p>"),
        ("headings", "<h1>h1</h1>\n<h2>h2</h2>\n<h3>h3</h3>\n<h4>h4</h4>"),
        ("inline marks", "<p><strong>bold</strong> <em>em</em> <s>strike</s> <u>u</u> <code>code</code></p>"),
        ("escaped entities", "<p>a &amp; b &lt; c &gt; d &quot;q&quot; &amp;amp;</p>"),
        ("unicode", "<p>h\u{e9}llo \u{2014} w\u{f6}rld \u{1F600} \u{4E2D}\u{6587}</p>"),
        ("nested lists", "<ul><li><p>one</p><ul><li><p>nested</p></li></ul></li><li><p>two</p></li></ul>"),
        ("ordered list", "<ol><li><p>first</p></li><li><p>second</p></li></ol>"),
        ("ordered list with start", "<ol start=\"3\"><li><p>x</p></li></ol>"),
        ("blockquote", "<blockquote><p>quoted</p></blockquote>"),
        ("code block", "<pre><code class=\"language-ts\">const a = 1 &lt; 2;</code></pre>"),
        ("horizontal rule", "<p>above</p>\n<hr>\n<p>below</p>"),
        ("table", "<table><tbody><tr><th><p>h1</p></th><th><p>h2</p></th></tr><tr><td><p>a</p></td><td><p>b</p></td></tr></tbody></table>"),
        ("table with spans", "<table style=\"width: 400px;\"><colgroup><col style=\"width: 200px;\"><col style=\"width: 200px;\"></colgroup><tbody><tr><th colspan=\"2\" rowspan=\"1\" colwidth=\"200,200\" style=\"width: 200px;\"><p>h</p></th></tr><tr><td colspan=\"1\" rowspan=\"1\" colwidth=\"200\" style=\"width: 200px;\"><p>a</p></td><td colspan=\"1\" rowspan=\"1\" colwidth=\"200\" style=\"width: 200px;\"><p>b</p></td></tr></tbody></table>"),
        ("spreadsheet table", "<table data-table-kind=\"spreadsheet\"><tbody><tr data-height=\"32\"><td data-source=\"=1+41\" data-style=\"{&quot;font&quot;:{&quot;b&quot;:true},&quot;fill&quot;:{&quot;color&quot;:&quot;#ffeeaa&quot;}}\"><p>42</p></td></tr></tbody></table>"),
        ("link", "<p><a href=\"https://example.com/x?a=1&amp;b=2\">link</a></p>"),
        ("hard break", "<p>line<br>break</p>"),
        ("html block", "<vektor-block data-block=\"html\" data-props=\"%7B%22html%22%3A%22%3Cp%3Eraw%3C%2Fp%3E%22%7D\"></vektor-block>"),
        ("extension block", "<vektor-block data-block=\"acme.quote\" data-props=\"%7B%22text%22%3A%22a%20%26%20b%22%7D\"></vektor-block>"),
        ("unknown element", "<div class=x>raw</div>"),
        ("empty paragraphs", "<p></p>\n<p>after empty</p>"),
        ("styled paragraph", "<p style=\"color: red\">styled</p>"),
        ("task list", "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><label contenteditable=\"false\"><input type=\"checkbox\" checked></label><div><p>done</p></div></li></ul>"),
        ("nested task list", "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><label contenteditable=\"false\"><input type=\"checkbox\"></label><div><p>a</p><ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"false\"><label contenteditable=\"false\"><input type=\"checkbox\"></label><div><p>b</p></div></li></ul></div></li></ul>"),
        ("mention", "<p><user-mention email=\"a@b.de\">@Ann</user-mention></p>"),
        ("document mention", "<p><document-mention data-document-id=\"d1\" data-href=\"/x\">@Doc</document-mention></p>"),
        ("image", "<p></p>\n<img src=\"/f/a.png\" alt=\"a\">"),
        ("numeric attribute values", "<p></p>\n<img src=\"/f/1.png\" alt=\"42\" title=\"7\">"),
        ("sub and sup", "<p><sub>a</sub><sup>b</sup></p>"),
        ("text style", "<p><span style=\"color: red; background-color: blue\">x</span></p>"),
        ("text align", "<p style=\"text-align: center\">c</p>"),
        ("indent", "<p style=\"margin-left: 4em\">i</p>"),
        ("column layout", "<div data-type=\"column-layout\" data-columns=\"2\"><div data-type=\"column-item\"><p>a</p></div><div data-type=\"column-item\"><p>b</p></div></div>"),
        ("comment anchor", "<p><span data-comment-id=\"c1\">x</span></p>"),
        ("ticket link", "<p><ticket-link data-ticket-id=\"AB-1\">AB-1</ticket-link></p>"),
        ("date picker", "<p><date-picker data-date=\"2020-01-02\">Jan</date-picker></p>"),
        ("figma embed", "<figma-embed data-figma-url=\"https://www.figma.com/file/a\"></figma-embed>"),
        ("file attachment", "<file-attachment src=\"/f/a.pdf\" filename=\"a.pdf\"></file-attachment>"),
        ("video", "<video src=\"/f/a.mp4\"></video>"),
        ("extension view", "<extension-view-block data-extension-id=\"e\" data-route-path=\"/r\"></extension-view-block>"),
    ];

    fn clean(html: &str) -> String {
        to_clean_html(&doc_from_content(Html, html))
    }

    #[test]
    fn keeps_one_top_level_block_per_line() {
        let html = "<h1>Title</h1>\n<p>one</p>\n<p>two</p>\n<hr>\n<p>three</p>";
        let out = clean(html);
        assert_eq!(out.split('\n').count(), 5);
        assert_eq!(out, html);
    }

    #[test]
    fn round_trips_without_drifting() {
        for (name, html) in CASES {
            let once = clean(html);
            let twice = clean(&once);
            assert_eq!(twice, once, "{}", name);
        }
    }

    /// Object-valued attributes (`data-style`) lose their key order through a
    /// Y.Doc: yrs keeps `Any::Map` in a `HashMap` and decode sorts keys. Same
    /// content, different JSON key order than the TS (Yjs keeps insertion order).
    /// Compared with each `data-style` JSON canonicalized; known limitation.
    fn canonical_data_style(html: &str) -> String {
        let pattern = regex::Regex::new(r#"data-style="([^"]*)""#).unwrap();
        pattern
            .replace_all(html, |caps: &regex::Captures| {
                let json = caps[1].replace("&quot;", "\"");
                let value: serde_json::Value = serde_json::from_str(&json).unwrap_or(serde_json::Value::Null);
                let sorted = sort_keys(&value).to_string().replace('"', "&quot;");
                format!("data-style=\"{sorted}\"")
            })
            .into_owned()
    }

    fn sort_keys(value: &serde_json::Value) -> serde_json::Value {
        match value {
            serde_json::Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                let mut sorted = serde_json::Map::new();
                for key in keys {
                    sorted.insert(key.clone(), sort_keys(&map[key]));
                }
                serde_json::Value::Object(sorted)
            }
            serde_json::Value::Array(items) => serde_json::Value::Array(items.iter().map(sort_keys).collect()),
            other => other.clone(),
        }
    }

    #[test]
    fn y_round_trip_matches_direct_render() {
        for (name, html) in CASES {
            let direct = doc_to_html(&html_to_doc(html));
            assert_eq!(canonical_data_style(&clean(html)), canonical_data_style(&direct), "{}", name);
        }
    }

    #[test]
    fn ordered_list_renders_its_default_start() {
        // TS `renderAttrs` writes every declared attribute, defaults included.
        assert_eq!(
            clean("<ol><li><p>first</p></li></ol>"),
            "<ol start=\"1\"><li><p>first</p></li></ol>"
        );
    }

    #[test]
    fn simple_cases_are_stable() {
        let identical = [
            "single paragraph",
            "several blocks",
            "headings",
            "inline marks",
            "nested lists",
            "ordered list with start",
            "blockquote",
            "code block",
            "horizontal rule",
            "hard break",
            "empty paragraphs",
            "mention",
            "image",
            "sub and sup",
        ];
        for (name, html) in CASES {
            if identical.contains(name) {
                assert_eq!(clean(html), *html, "{}", name);
            }
        }
    }

    #[test]
    fn exact_attribute_rendering() {
        assert_eq!(
            clean("<p>a &amp; b &lt; c &gt; d &quot;q&quot; &amp;amp;</p>"),
            "<p>a &amp; b &lt; c &gt; d \"q\" &amp;amp;</p>"
        );
        assert_eq!(
            clean("<p><a href=\"https://example.com/x?a=1&amp;b=2\">link</a></p>"),
            "<p><a target=\"_blank\" rel=\"noopener noreferrer nofollow\" href=\"https://example.com/x?a=1&amp;b=2\">link</a></p>"
        );
        assert_eq!(
            clean("<p><span style=\"color: red; background-color: blue\">x</span></p>"),
            "<p><span style=\"background-color: blue; color: red;\">x</span></p>"
        );
        assert_eq!(clean("<p style=\"text-align: center\">c</p>"), "<p style=\"text-align: center;\">c</p>");
        assert_eq!(clean("<p style=\"margin-left: 4em\">i</p>"), "<p style=\"margin-left: 4em;\">i</p>");
        assert_eq!(
            clean("<p><span data-comment-id=\"c1\">x</span></p>"),
            "<p><span data-comment-id=\"c1\" class=\"comment-anchor\">x</span></p>"
        );
        assert_eq!(
            clean("<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><label contenteditable=\"false\"><input type=\"checkbox\" checked></label><div><p>done</p></div></li></ul>"),
            "<ul data-type=\"taskList\"><li data-type=\"taskItem\" data-checked=\"true\"><label contenteditable=\"false\"><input type=\"checkbox\" checked=\"\"></label><div><p>done</p></div></li></ul>"
        );
        assert_eq!(
            clean("<p><date-picker data-date=\"2020-01-02\">Jan</date-picker></p>"),
            "<p><date-picker data-date=\"2020-01-02\">2 January 2020</date-picker></p>"
        );
    }

    #[test]
    fn empty_content_gets_one_empty_block() {
        assert_eq!(clean(""), "<p></p>");
    }

    #[test]
    fn empty_fragment_is_empty_string() {
        let doc = Doc::new();
        doc.get_or_insert_xml_fragment("default");
        assert_eq!(to_clean_html(&doc), "");
    }

    #[test]
    fn append_only_log_round_trips() {
        let lines: Vec<String> = (0..400)
            .map(|i| format!("<p>2026-07-25T00:00:00Z rss={} conns={} note=log line {}</p>", i, i % 7, i))
            .collect();
        let html = lines.join("\n");
        assert_eq!(clean(&html), html);
    }

    #[test]
    fn source_code_round_trips_through_one_code_block() {
        let code = "export default async function () {\n  return 1 < 2;\n}\n";
        let doc = doc_from_content(SourceCode, code);
        assert_eq!(content_from_doc(SourceCode, &doc), code);
        assert!(to_clean_html(&doc).contains("language-javascript"));
    }

    #[test]
    fn update_round_trip() {
        use yrs::{ReadTxn, StateVector};
        let doc = doc_from_content(Html, "<p>hi <strong>there</strong></p>");
        let update = doc.transact().encode_state_as_update_v1(&StateVector::default());
        let rebuilt = doc_from_update(&update).unwrap();
        assert_eq!(to_clean_html(&rebuilt), "<p>hi <strong>there</strong></p>");
    }
}
