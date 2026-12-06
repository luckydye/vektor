//! Port of `server/src/documents/mentions.ts`.
//!
//! Extracts `<user-mention email="...">` elements from document HTML.

use super::schema::element::{html_to_plain_text, is_block_tag, parse_html, HtmlNode, HtmlTag};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedMention {
    pub email: String,
    pub label: Option<String>,
}

fn email_attr(tag: &HtmlTag) -> Option<String> {
    tag.attributes
        .iter()
        .find(|attr| attr.name == "email")
        .and_then(|attr| attr.value.as_ref())
        .map(|v| v.value.clone())
}

fn traverse(nodes: &[HtmlNode], callback: &mut dyn FnMut(&HtmlTag)) {
    for node in nodes {
        if let HtmlNode::Tag(tag) = node {
            callback(tag);
            if let Some(body) = &tag.body {
                traverse(body, callback);
            }
        }
    }
}

/// Mentions in document order. Example: `<user-mention email="john@example.com">@John Doe</user-mention>`
/// yields `{ email: "john@example.com", label: Some("John Doe") }`.
pub fn extract_mentions_from_html(html: &str) -> Vec<ExtractedMention> {
    let mut mentions: Vec<ExtractedMention> = Vec::new();
    let ast = parse_html(html);
    traverse(&ast, &mut |tag: &HtmlTag| {
        if tag.name != "user-mention" {
            return;
        }
        let email = match email_attr(tag) {
            Some(email) if !email.is_empty() => email,
            _ => return,
        };
        let mut label: Option<String> = None;
        if let Some(body) = &tag.body {
            for child in body {
                if let HtmlNode::Text(text) = child {
                    let stripped = text.value.strip_prefix('@').unwrap_or(&text.value);
                    label = Some(crate::wire::trim(stripped).to_string());
                    break;
                }
            }
        }
        mentions.push(ExtractedMention { email, label });
    });
    mentions
}

/// Unique mentioned emails, in first-seen order.
pub fn get_unique_mentioned_emails(html: &str) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for mention in extract_mentions_from_html(html) {
        if seen.insert(mention.email.clone()) {
            out.push(mention.email);
        }
    }
    out
}

fn visit(
    html: &str,
    nodes: &[HtmlNode],
    block: Option<&HtmlTag>,
    contexts: &mut Vec<(String, Vec<String>)>,
) {
    for node in nodes {
        let tag = match node {
            HtmlNode::Tag(tag) => tag,
            _ => continue,
        };
        if tag.name == "user-mention" {
            if let Some(email) = email_attr(tag) {
                if !email.is_empty() {
                    record(html, contexts, &email, block.unwrap_or(tag));
                    continue;
                }
            }
        }
        if let Some(body) = &tag.body {
            let next = if is_block_tag(&tag.name.to_lowercase()) { Some(tag) } else { block };
            visit(html, body, next, contexts);
        }
    }
}

fn record(html: &str, contexts: &mut Vec<(String, Vec<String>)>, email: &str, node: &HtmlTag) {
    let end = node.end.min(html.len());
    let text = html_to_plain_text(&html[node.start..end]);
    if text.is_empty() {
        return;
    }
    let key = crate::wire::trim(email).to_lowercase();
    for entry in contexts.iter_mut() {
        if entry.0 == key {
            if !entry.1.contains(&text) {
                entry.1.push(text);
            }
            return;
        }
    }
    contexts.push((key, vec![text]));
}

/// The text around every mention, keyed by lowercased email (insertion
/// ordered). The excerpt is the innermost block the mention sits in.
pub fn get_mention_contexts(html: &str) -> Vec<(String, Vec<String>)> {
    let mut contexts: Vec<(String, Vec<String>)> = Vec::new();
    let ast = parse_html(html);
    visit(html, &ast, None, &mut contexts);
    contexts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_mentions() {
        let html = "<p>Hey <user-mention email=\"john@example.com\">@John Doe</user-mention>, check this out!</p>";
        assert_eq!(
            extract_mentions_from_html(html),
            vec![ExtractedMention { email: "john@example.com".to_string(), label: Some("John Doe".to_string()) }]
        );
        assert_eq!(get_unique_mentioned_emails(html), vec!["john@example.com".to_string()]);
    }

    #[test]
    fn mention_context_is_the_innermost_block() {
        let html = "<ul><li>one <user-mention email=\"A@x.de\">@A</user-mention></li><li>two</li></ul>";
        let contexts = get_mention_contexts(html);
        assert_eq!(contexts.len(), 1);
        assert_eq!(contexts[0].0, "a@x.de");
        assert_eq!(contexts[0].1, vec!["\u{2022} one @A".to_string()]);
    }
}
