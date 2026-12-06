//! Markdown for message-like rich text (comments, chat, canvas bodies):
//! markdown to sanitized HTML, and a document tree back to markdown.

use pulldown_cmark::{html, CowStr, Event, Options, Parser, Tag, TagEnd};

use super::content::sanitize_message_html;
use super::schema::element::escape_html;
use super::schema::specs::DocNode;
use crate::wire::{decode_uri_component, encode_uri_component};

fn document_reference_id(href: &str) -> Option<String> {
    if let Some(id) = href.strip_prefix("doc:") {
        return (!id.is_empty()).then(|| id.to_owned());
    }
    let rest = href.strip_prefix('/')?;
    let (_space, rest) = rest.split_once('/')?;
    let id = rest.strip_prefix("doc/")?;
    let id: String = id.chars().take_while(|c| !matches!(c, '/' | '?' | '#')).collect();
    (!id.is_empty()).then_some(id)
}

fn user_mention_email(href: &str) -> Option<String> {
    let raw = href.strip_prefix("mention:")?;
    let email = decode_uri_component(raw).unwrap_or_else(|| raw.to_owned());
    (!email.is_empty()).then_some(email)
}

fn is_safe_link(href: &str) -> bool {
    let lower = href.to_ascii_lowercase();
    ["http:", "https:", "mailto:", "doc:", "mention:", "/", "#"]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

/// Markdown (GFM, single newlines as breaks) as sanitized HTML. Raw HTML in the
/// markdown is shown as text; links to documents and `mention:` links become
/// mention elements; links with other schemes lose their target.
pub fn render_message_markdown(content: &str) -> String {
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut closers: Vec<&'static str> = Vec::new();
    let events = Parser::new_ext(content, options).map(|event| match event {
        Event::SoftBreak => Event::HardBreak,
        Event::Html(raw) | Event::InlineHtml(raw) => Event::Html(CowStr::from(escape_html(&raw))),
        Event::Start(Tag::Link { dest_url, title, .. }) => {
            let href = if is_safe_link(&dest_url) { dest_url.to_string() } else { "#".to_owned() };
            let open = if let Some(id) = document_reference_id(&href) {
                closers.push("</document-mention>");
                format!(
                    "<document-mention data-document-id=\"{}\" data-href=\"{}\">",
                    escape_html(&id),
                    escape_html(&href)
                )
            } else if let Some(email) = user_mention_email(&href) {
                closers.push("</user-mention>");
                format!("<user-mention email=\"{}\">", escape_html(&email))
            } else {
                closers.push("</a>");
                let title = if title.is_empty() {
                    String::new()
                } else {
                    format!(" title=\"{}\"", escape_html(&title))
                };
                format!(
                    "<a href=\"{}\"{title} target=\"_blank\" rel=\"noopener noreferrer\">",
                    escape_html(&href)
                )
            };
            Event::Html(CowStr::from(open))
        }
        Event::End(TagEnd::Link) => Event::Html(CowStr::from(closers.pop().unwrap_or("</a>"))),
        other => other,
    });
    let mut out = String::new();
    html::push_html(&mut out, events);
    // pulldown-cmark breaks the line between an item's text and its nested
    // list; that newline would become a trailing space in the item's text.
    let out = crate::static_regex!(r"\n(<(?:ul|ol)[ >])").replace_all(&out, "$1");
    // A table is the one block that can be wider than the column that holds it:
    // wrapped, it scrolls sideways without stretching every chat message. Raw
    // HTML was escaped above, so every `<table>` here is a markdown table.
    let out = out
        .replace("<table>", "<div class=\"markdown-table-scroll\"><table>")
        .replace("</table>", "</table></div>");
    sanitize_message_html(&out)
}

fn escape_markdown_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        if matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn escape_parens(value: &str) -> String {
    value.replace('(', "\\(").replace(')', "\\)")
}

fn attr_string(node: &DocNode, key: &str) -> Option<String> {
    match node.attrs.as_ref()?.get(key)? {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => Some(s.clone()),
        other => Some(crate::wire::value_to_string(other)),
    }
}

fn serialize_inline(node: &DocNode) -> String {
    let text = node.text.as_deref().unwrap_or("");
    let mut content = escape_markdown_text(text);
    for mark in node.marks.iter().flatten() {
        match mark.ty.as_str() {
            "code" => content = format!("`{}`", text.replace('`', "\\`")),
            "bold" => content = format!("**{content}**"),
            "italic" => content = format!("*{content}*"),
            "strike" => content = format!("~~{content}~~"),
            "link" => {
                let href = mark
                    .attrs
                    .as_ref()
                    .and_then(|attrs| attrs.get("href"))
                    .map(crate::wire::value_to_string)
                    .unwrap_or_default();
                content = format!("[{content}]({})", escape_parens(&href));
            }
            _ => {}
        }
    }
    content
}

fn serialize_node(node: &DocNode, depth: usize) -> String {
    if node.ty == "text" {
        return serialize_inline(node);
    }
    if node.ty == "hardBreak" {
        return "  \n".to_owned();
    }
    let children: &[DocNode] = node.content.as_deref().unwrap_or(&[]);
    let inline = || children.iter().map(|child| serialize_node(child, depth)).collect::<String>();
    match node.ty.as_str() {
        "mention" => {
            let label = attr_string(node, "label").or_else(|| attr_string(node, "id")).unwrap_or_default();
            let label = label.strip_prefix('@').unwrap_or(&label).to_owned();
            let id = attr_string(node, "id").unwrap_or_default();
            if label.is_empty() {
                String::new()
            } else if id.is_empty() {
                format!("@{}", escape_markdown_text(&label))
            } else {
                format!("[@{}](mention:{})", escape_markdown_text(&label), escape_parens(&encode_uri_component(&id)))
            }
        }
        "documentMention" => {
            let label = attr_string(node, "label")
                .or_else(|| attr_string(node, "documentId"))
                .unwrap_or_default();
            let label = label.strip_prefix('@').unwrap_or(&label).to_owned();
            let href = escape_parens(&attr_string(node, "href").unwrap_or_default());
            if label.is_empty() || href.is_empty() {
                String::new()
            } else {
                format!("[@{}]({href})", escape_markdown_text(&label))
            }
        }
        "doc" => children.iter().map(|child| serialize_node(child, depth)).collect::<Vec<_>>().join("\n\n"),
        "heading" => {
            let level = node
                .attrs
                .as_ref()
                .and_then(|attrs| attrs.get("level"))
                .and_then(|level| level.as_f64().or_else(|| level.as_str()?.parse().ok()))
                .unwrap_or(1.0)
                .clamp(1.0, 6.0) as usize;
            format!("{} {}", "#".repeat(level), inline())
        }
        "bulletList" => children
            .iter()
            .map(|child| format!("{}- {}", "  ".repeat(depth), serialize_node(child, depth + 1)))
            .collect::<Vec<_>>()
            .join("\n"),
        "orderedList" => {
            let start = node
                .attrs
                .as_ref()
                .and_then(|attrs| attrs.get("start"))
                .and_then(|start| start.as_i64().or_else(|| start.as_str()?.parse().ok()))
                .unwrap_or(1);
            children
                .iter()
                .enumerate()
                .map(|(index, child)| {
                    format!("{}{}. {}", "  ".repeat(depth), start + index as i64, serialize_node(child, depth + 1))
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        "listItem" => children.iter().map(|child| serialize_node(child, depth)).collect::<Vec<_>>().join("\n"),
        _ => inline(),
    }
}

/// The nodes of a fragment as markdown: headings, lists, emphasis, code, links
/// and mentions; any other block is its inline text.
pub fn nodes_to_markdown(nodes: Vec<DocNode>) -> String {
    let mut doc = DocNode::new("doc");
    doc.content = Some(nodes);
    serialize_node(&doc, 0).trim().to_owned()
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_are_wrapped_to_scroll() {
        let html = render_message_markdown("| a | b |\n|---|---|\n| 1 | 2 |");
        assert!(html.contains("<div class=\"markdown-table-scroll\"><table>"), "{html}");
        assert!(html.contains("</table></div>"), "{html}");
        // Inline HTML is escaped, so a literal table tag is not wrapped.
        let raw = render_message_markdown("<table></table>");
        assert!(!raw.contains("markdown-table-scroll"), "{raw}");
    }
}