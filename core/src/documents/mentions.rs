use super::schema::element::{parse_html, HtmlNode, HtmlTag};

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
    }
}
