use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Cursor, Read};

use regex::Captures;

use crate::wire;
use crate::time;

const MAX_TEXT_UNITS: usize = 512_000;

const TEXT_MIME_TYPES: &[&str] = &[
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "application/xml",
    "text/xml",
];

const TEXT_EXTENSIONS: &[&str] = &["txt", "md", "csv", "json", "xml"];

const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_MIME: &str = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const MAX_UNZIPPED_BYTES: u64 = 64 * 1024 * 1024;

fn decode_utf8(bytes: &[u8]) -> Cow<'_, str> {
    String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
}

use crate::static_regex as re;

type Archive<'a> = zip::ZipArchive<Cursor<&'a [u8]>>;

/// The text between the tags of an XML part, read as it inflates so that the part is never held
/// whole. Whitespace collapses, and reading stops once there is as much text as is kept.
fn xml_text(xml: impl Read) -> std::io::Result<String> {
    let mut xml = BufReader::new(xml.take(MAX_UNZIPPED_BYTES));
    let mut out = String::new();
    let mut units = 0;
    let mut run = Vec::new();
    while units < MAX_TEXT_UNITS {
        run.clear();
        if xml.read_until(b'<', &mut run)? == 0 {
            break;
        }
        if run.last() == Some(&b'<') {
            run.pop();
            xml.skip_until(b'>')?;
        }
        let text = decode_utf8(&run);
        // A tag separates words, and so does whitespace.
        for word in text.split_whitespace() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(word);
            units += wire::utf16_len(word) + 1;
        }
    }
    Ok(out)
}

fn extract_docx_text(buffer: &[u8]) -> String {
    let Ok(mut archive) = Archive::new(Cursor::new(buffer)) else { return String::new() };
    let Ok(document) = archive.by_name("word/document.xml") else { return String::new() };
    xml_text(document).unwrap_or_default()
}

fn extract_xlsx_text(buffer: &[u8]) -> String {
    xlsx_to_text(buffer).unwrap_or_default()
}

fn extract_pptx_text(buffer: &[u8]) -> String {
    let Ok(mut archive) = Archive::new(Cursor::new(buffer)) else { return String::new() };
    let slide = re!(r"^ppt/slides/slide\d+\.xml$");
    let mut slide_texts: Vec<String> = Vec::new();
    for index in 0..archive.len() {
        let Ok(entry) = archive.by_index(index) else { return String::new() };
        if slide.is_match(entry.name()) {
            let Ok(text) = xml_text(entry) else { return String::new() };
            slide_texts.push(text);
        }
    }
    slide_texts.join("\n")
}

/// What a file's text can be read from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextSource {
    /// Its first bytes, since the text is cut at a length anyway.
    Head(u64),
    Whole,
    Nothing,
}

pub(crate) fn text_source(original_name: &str, mime_type: Option<&str>) -> TextSource {
    let ext = super::file_types::extension_of(original_name);
    let mime = mime_type.unwrap_or("");
    if TEXT_MIME_TYPES.contains(&mime) || TEXT_EXTENSIONS.contains(&ext.as_str()) {
        // A UTF-16 unit is at most three bytes of UTF-8; the rest covers a byte order mark and a cut character.
        return TextSource::Head(MAX_TEXT_UNITS as u64 * 3 + 8);
    }
    if [DOCX_MIME, XLSX_MIME, PPTX_MIME].contains(&mime) || ["docx", "xlsx", "pptx"].contains(&ext.as_str()) {
        return TextSource::Whole;
    }
    TextSource::Nothing
}

pub fn extract_file_text_from_buffer(
    buffer: &[u8],
    original_name: &str,
    mime_type: Option<&str>,
) -> Option<String> {
    let ext = super::file_types::extension_of(original_name);
    let mime = mime_type.unwrap_or("");

    if TEXT_MIME_TYPES.contains(&mime) || TEXT_EXTENSIONS.contains(&ext.as_str()) {
        return Some(wire::slice_utf16(&decode_utf8(buffer), MAX_TEXT_UNITS).to_owned());
    }

    if mime == DOCX_MIME || ext == "docx" {
        return Some(wire::slice_utf16(&extract_docx_text(buffer), MAX_TEXT_UNITS).to_owned());
    }
    if mime == XLSX_MIME || ext == "xlsx" {
        return Some(wire::slice_utf16(&extract_xlsx_text(buffer), MAX_TEXT_UNITS).to_owned());
    }
    if mime == PPTX_MIME || ext == "pptx" {
        return Some(wire::slice_utf16(&extract_pptx_text(buffer), MAX_TEXT_UNITS).to_owned());
    }

    None
}

const BUILTIN_DATE_FORMAT_IDS: &[i64] = &[14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47];
const XLSX_EPOCH_1900: i64 = -2_209_161_600_000;
const XLSX_EPOCH_1904: i64 = -2_082_844_800_000;

#[derive(Debug, Clone, PartialEq)]
enum XlsxValue {
    Null,
    Str(String),
    Num(f64),
    Bool(bool),
    Date(i64),
}

impl XlsxValue {
    fn is_blank(&self) -> bool {
        matches!(self, XlsxValue::Null) || matches!(self, XlsxValue::Str(s) if s.is_empty())
    }
}

struct Workbook<'a> {
    archive: Archive<'a>,
    /// How much more the parts may inflate to.
    budget: u64,
    sheets: Vec<(String, String)>,
    strings: Vec<String>,
    date_styles: Vec<bool>,
    date1904: bool,
}

fn decode_xml(value: &str) -> String {
    let code_point = |n: u32| -> String {
        char::from_u32(n).map(|c| c.to_string()).unwrap_or_else(|| "\u{fffd}".to_owned())
    };
    let hex = re!(r"&#x([0-9a-fA-F]+);").replace_all(value, |c: &Captures| {
        code_point(u32::from_str_radix(&c[1], 16).unwrap_or(0xfffd))
    });
    let dec = re!(r"&#(\d+);").replace_all(&hex, |c: &Captures| {
        code_point(c[1].parse::<u32>().unwrap_or(0xfffd))
    });
    let named = dec
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    re!(r"_x([0-9a-fA-F]{4})_")
        .replace_all(&named, |c: &Captures| {
            code_point(u32::from_str_radix(&c[1], 16).unwrap_or(0xfffd))
        })
        .into_owned()
}

fn attributes(tag_body: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    for caps in re!(r#"([\w:.-]+)\s*=\s*"([^"]*)""#).captures_iter(tag_body) {
        attrs.insert(caps[1].to_owned(), decode_xml(&caps[2]));
    }
    attrs
}

fn column_index(reference: Option<&str>) -> Option<usize> {
    let reference = reference?;
    let letters: String = reference.chars().take_while(|c| c.is_ascii_uppercase()).collect();
    if letters.is_empty() {
        return None;
    }
    let mut index = 0usize;
    for ch in letters.chars() {
        index = index * 26 + (ch as usize - 64);
    }
    Some(index - 1)
}

fn part_text(archive: &mut Archive, budget: &mut u64, path: &str) -> Result<Option<String>, String> {
    let entry = match archive.by_name(path) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let size = entry.size();
    *budget = budget.checked_sub(size).ok_or("archive inflates past the limit")?;
    let mut data: Vec<u8> = Vec::with_capacity(size as usize);
    entry.take(size).read_to_end(&mut data).map_err(|e| e.to_string())?;
    if data.starts_with(b"\xef\xbb\xbf") {
        data.drain(..3);
    }
    Ok(Some(match String::from_utf8(data) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    }))
}

fn resolve_target(target: &str, base_dir: &str) -> String {
    if let Some(rest) = target.strip_prefix('/') {
        return rest.to_owned();
    }
    let joined = format!("{base_dir}/{target}");
    let mut stack: Vec<&str> = Vec::new();
    for segment in joined.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            stack.pop();
        } else {
            stack.push(segment);
        }
    }
    stack.join("/")
}

fn rich_text(inner: &str) -> String {
    let without_phonetics = re!(r"<rPh\b[\s\S]*?</rPh>").replace_all(inner, "").into_owned();
    let mut text = String::new();
    for caps in re!(r"<t\b[^>]*/>|<t\b[^>]*>([\s\S]*?)</t>").captures_iter(&without_phonetics) {
        if let Some(m) = caps.get(1) {
            text.push_str(&decode_xml(m.as_str()));
        }
    }
    text
}

fn parse_shared_strings(xml: Option<&str>) -> Vec<String> {
    let xml = match xml {
        Some(xml) => xml,
        None => return Vec::new(),
    };
    re!(r"<si\b[^>]*/>|<si\b[^>]*>([\s\S]*?)</si>")
        .captures_iter(xml)
        .map(|caps| caps.get(1).map_or(String::new(), |m| rich_text(m.as_str())))
        .collect()
}

fn format_placeholders(code: &str) -> String {
    let s = re!(r"\[[^\]]*\]").replace_all(code, "").into_owned();
    let s = re!(r#""[^"]*""#).replace_all(&s, "").into_owned();
    re!(r"\\.").replace_all(&s, "").into_owned()
}

fn is_date_format(code: &str) -> bool {
    format_placeholders(code)
        .chars()
        .any(|c| matches!(c.to_ascii_lowercase(), 'y' | 'm' | 'd' | 'h' | 's'))
}

fn parse_date_styles(xml: Option<&str>) -> Vec<bool> {
    let xml = match xml {
        Some(xml) => xml,
        None => return Vec::new(),
    };
    let mut custom: HashMap<i64, String> = HashMap::new();
    for caps in re!(r"<numFmt\b([^>]*)/>").captures_iter(xml) {
        let attrs = attributes(&caps[1]);
        let id = attrs.get("numFmtId").map_or(f64::NAN, |v| wire::parse_number(v));
        if !id.is_nan() {
            custom.insert(id as i64, attrs.get("formatCode").cloned().unwrap_or_default());
        }
    }

    let cell_xfs = re!(r"<cellXfs\b[^>]*>([\s\S]*?)</cellXfs>")
        .captures(xml)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_owned()))
        .unwrap_or_default();
    let mut date_styles = Vec::new();
    for caps in re!(r"<xf\b([^>]*?)/?>").captures_iter(&cell_xfs) {
        let attrs = attributes(&caps[1]);
        let id = attrs.get("numFmtId").map_or(0.0, |v| wire::parse_number(v));
        let id = if id.is_nan() { i64::MIN } else { id as i64 };
        date_styles.push(
            BUILTIN_DATE_FORMAT_IDS.contains(&id)
                || is_date_format(custom.get(&id).map_or("", |s| s.as_str())),
        );
    }
    date_styles
}

fn parse_workbook(bytes: &[u8]) -> Result<Workbook<'_>, String> {
    let mut archive = Archive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut budget = MAX_UNZIPPED_BYTES;
    let mut part = |path: &str| part_text(&mut archive, &mut budget, path);
    let workbook_xml = part("xl/workbook.xml")?
        .ok_or_else(|| "not an xlsx file: xl/workbook.xml is missing".to_owned())?;

    let mut rels: HashMap<String, String> = HashMap::new();
    let rels_xml = part("xl/_rels/workbook.xml.rels")?.unwrap_or_default();
    for caps in re!(r"<Relationship\b([^>]*)/>").captures_iter(&rels_xml) {
        let attrs = attributes(&caps[1]);
        if let (Some(id), Some(target)) = (attrs.get("Id"), attrs.get("Target")) {
            if !id.is_empty() && !target.is_empty() {
                rels.insert(id.clone(), resolve_target(target, "xl"));
            }
        }
    }

    let mut sheets: Vec<(String, String)> = Vec::new();
    for caps in re!(r"<sheet\b([^>]*)/>").captures_iter(&workbook_xml) {
        let attrs = attributes(&caps[1]);
        let rel_id = attrs.get("r:id").or_else(|| attrs.get("id"));
        let number = sheets.len() + 1;
        let name = attrs.get("name").cloned().unwrap_or_else(|| format!("Sheet{number}"));
        let path = rel_id
            .and_then(|id| rels.get(id))
            .filter(|p| !p.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("xl/worksheets/sheet{number}.xml"));
        sheets.push((name, path));
    }

    let strings = parse_shared_strings(part("xl/sharedStrings.xml")?.as_deref());
    let date_styles = parse_date_styles(part("xl/styles.xml")?.as_deref());
    let date1904 = re!(r#"<workbookPr\b[^>]*date1904="(1|true)""#).is_match(&workbook_xml);
    Ok(Workbook { archive, budget, sheets, strings, date_styles, date1904 })
}

fn serial_to_ms(serial: f64, date1904: bool) -> Option<i64> {
    let epoch = if date1904 {
        XLSX_EPOCH_1904
    } else if serial > 59.0 {
        XLSX_EPOCH_1900
    } else {
        XLSX_EPOCH_1900 + time::DAY_MS
    };
    let ms = (epoch as f64 + serial * time::DAY_MS as f64 + 0.5).floor();
    if ms.is_finite() && ms.abs() <= 8.64e15 {
        Some(ms as i64)
    } else {
        None
    }
}

fn read_cell(attrs: &HashMap<String, String>, body: &str, workbook: &Workbook) -> XlsxValue {
    let kind = attrs.get("t").map_or("n", |t| t.as_str());
    let text: Option<String> = re!(r"<v\b[^>]*>([\s\S]*?)</v>")
        .captures(body)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_owned()));

    match kind {
        "s" => {
            let index = text.as_deref().map_or(f64::NAN, wire::parse_number);
            let value = if index.is_nan() || index < 0.0 || index.fract() != 0.0 {
                None
            } else {
                workbook.strings.get(index as usize)
            };
            return XlsxValue::Str(value.cloned().unwrap_or_default());
        }
        "inlineStr" => return XlsxValue::Str(rich_text(body)),
        "str" => return XlsxValue::Str(decode_xml(text.as_deref().unwrap_or(""))),
        "b" => return XlsxValue::Bool(text.as_deref() == Some("1")),
        "e" => return XlsxValue::Null,
        "d" => {
            let raw = text.unwrap_or_default();
            return match time::parse_iso_ms(&raw) {
                Some(ms) => XlsxValue::Date(ms),
                None => XlsxValue::Str(raw),
            };
        }
        _ => {}
    }

    let text = match text {
        Some(t) if !t.is_empty() => t,
        _ => return XlsxValue::Null,
    };
    let value = wire::parse_number(&text);
    if value.is_nan() {
        return XlsxValue::Null;
    }

    let style = attrs.get("s").map_or(0.0, |s| wire::parse_number(s));
    let is_date_style = !style.is_nan()
        && style >= 0.0
        && workbook.date_styles.get(style as usize).copied().unwrap_or(false);
    if is_date_style {
        if let Some(ms) = serial_to_ms(value, workbook.date1904) {
            return XlsxValue::Date(ms);
        }
    }
    XlsxValue::Num(value)
}

fn row_line(cells: &[XlsxValue]) -> String {
    let mut line = String::new();
    for (column, value) in cells.iter().enumerate() {
        if column > 0 {
            line.push('\t');
        }
        match value {
            XlsxValue::Null => {}
            XlsxValue::Str(s) => line.push_str(s),
            XlsxValue::Num(n) => line.push_str(&wire::number_to_string(*n)),
            XlsxValue::Bool(b) => line.push_str(if *b { "true" } else { "false" }),
            XlsxValue::Date(ms) => line.push_str(&time::iso_from_ms(*ms)),
        }
    }
    line.truncate(line.trim_end().len());
    line
}

/// The lines of a sheet, in row order; blank rows are left out.
fn read_sheet_lines(xml: &str, workbook: &Workbook) -> Vec<String> {
    let sheet_data = re!(r"<sheetData\b[^>]*>([\s\S]*?)</sheetData>")
        .captures(xml)
        .and_then(|c| c.get(1))
        .map_or("", |m| m.as_str());

    let row_re = re!(r"<row\b([^>]*?)/>|<row\b([^>]*?)>([\s\S]*?)</row>");
    let cell_re = re!(r"<c\b([^>]*?)/>|<c\b([^>]*?)>([\s\S]*?)</c>");

    let mut lines: std::collections::BTreeMap<usize, String> = std::collections::BTreeMap::new();
    let mut next_row = 0usize;

    for row_match in row_re.captures_iter(sheet_data) {
        let row_attrs = attributes(
            row_match.get(1).or_else(|| row_match.get(2)).map_or("", |m| m.as_str()),
        );
        let row_index: usize = match row_attrs.get("r").filter(|r| !r.is_empty()) {
            Some(r) => {
                let n = wire::parse_number(r) - 1.0;
                if n.is_nan() || n < 0.0 { next_row } else { n as usize }
            }
            None => next_row,
        };
        next_row = row_index + 1;

        let mut cells: Vec<XlsxValue> = Vec::new();
        let mut next_column = 0usize;
        let row_body = row_match.get(3).map_or("", |m| m.as_str());
        for cell_match in cell_re.captures_iter(row_body) {
            let attrs = attributes(
                cell_match.get(1).or_else(|| cell_match.get(2)).map_or("", |m| m.as_str()),
            );
            let column =
                column_index(attrs.get("r").map(|r| r.as_str())).unwrap_or(next_column);
            next_column = column + 1;
            if cells.len() <= column {
                cells.resize(column + 1, XlsxValue::Null);
            }
            cells[column] =
                read_cell(&attrs, cell_match.get(3).map_or("", |m| m.as_str()), workbook);
        }

        // A row that repeats an earlier number replaces it, blank or not.
        if cells.iter().all(XlsxValue::is_blank) {
            lines.remove(&row_index);
        } else {
            lines.insert(row_index, row_line(&cells));
        }
    }
    lines.into_values().collect()
}

pub fn xlsx_to_text(bytes: &[u8]) -> Result<String, String> {
    let mut workbook = parse_workbook(bytes)?;
    let mut sheets: Vec<String> = Vec::new();
    for (_, path) in std::mem::take(&mut workbook.sheets) {
        let Some(xml) = part_text(&mut workbook.archive, &mut workbook.budget, &path)? else {
            continue;
        };
        let lines = read_sheet_lines(&xml, &workbook);
        if !lines.is_empty() {
            sheets.push(lines.join("\n"));
        }
    }
    Ok(sheets.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn zip_of(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for (name, body) in parts {
            writer.start_file(*name, options).unwrap();
            writer.write_all(body.as_bytes()).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn plain_text_and_unsupported_types() {
        assert_eq!(
            extract_file_text_from_buffer(b"hello", "a.bin", Some("text/plain")).as_deref(),
            Some("hello")
        );
        assert_eq!(
            extract_file_text_from_buffer(b"{\"a\":1}", "A.JSON", None).as_deref(),
            Some("{\"a\":1}")
        );
        assert_eq!(extract_file_text_from_buffer(b"\xef\xbb\xbfhi", "a.txt", None).as_deref(), Some("hi"));
        assert_eq!(extract_file_text_from_buffer(b"x", "a.png", Some("image/png")), None);
    }

    #[test]
    fn docx_paragraphs() {
        let xml = r#"<w:document><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p><w:p w:rsid="1"><w:r><w:t>Two</w:t></w:r></w:p></w:body></w:document>"#;
        let docx = zip_of(&[("word/document.xml", xml)]);
        let text = extract_file_text_from_buffer(&docx, "a.docx", None).unwrap();
        assert_eq!(text, "One Two");
        assert_eq!(extract_file_text_from_buffer(b"not a zip", "a.docx", None).as_deref(), Some(""));
    }

    #[test]
    fn pptx_slides_in_archive_order() {
        let pptx = zip_of(&[
            ("ppt/slides/slide1.xml", "<a:t>First</a:t>"),
            ("ppt/slides/_rels/slide1.xml.rels", "<x/>"),
            ("ppt/slides/slide2.xml", "<a:t>Second</a:t>"),
        ]);
        assert_eq!(
            extract_file_text_from_buffer(&pptx, "a.pptx", None).as_deref(),
            Some("First\nSecond")
        );
    }

    #[test]
    fn xlsx_cells_dates_and_sheets() {
        let workbook = r#"<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/></sheets></workbook>"#;
        let rels = r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>"#;
        let strings = r#"<sst><si><t>Name</t></si><si><r><t>Ann</t></r><r><t>e</t></r></si></sst>"#;
        let styles = r#"<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>"#;
        let sheet1 = r#"<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>2.5</v></c></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" s="1"><v>45292</v></c><c r="C3" t="b"><v>1</v></c></row></sheetData></worksheet>"#;
        let sheet2 = r#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x &amp; y</t></is></c></row></sheetData></worksheet>"#;
        let xlsx = zip_of(&[
            ("xl/workbook.xml", workbook),
            ("xl/_rels/workbook.xml.rels", rels),
            ("xl/sharedStrings.xml", strings),
            ("xl/styles.xml", styles),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
        ]);
        let text = xlsx_to_text(&xlsx).unwrap();
        assert_eq!(text, "Name\t\t2.5\nAnne\t2024-01-01T00:00:00.000Z\ttrue\n\nx & y");
    }

}
