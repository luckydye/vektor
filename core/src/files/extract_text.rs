//! Searchable text from uploaded files. Port of `server/src/files/extractText.ts`,
//! including the XLSX reader it calls (`xlsxToText` in `server/src/utils/xlsx.ts`)
//! and the bounded unzip of `server/src/utils/zip.ts`.

use std::collections::HashMap;
use std::io::{Cursor, Read};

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

/// Ceiling for archives nobody has vouched for (`DEFAULT_MAX_UNZIPPED_BYTES`).
const MAX_UNZIPPED_BYTES: u64 = 64 * 1024 * 1024;

/// `new TextDecoder().decode(bytes)`: lossy UTF-8, a leading BOM dropped.
fn decode_utf8(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    match text.strip_prefix('\u{feff}') {
        Some(rest) => rest.to_owned(),
        None => text.into_owned(),
    }
}

use crate::search::text::strip_tags as strip_xml_tags;
use crate::static_regex as re;

/// Every entry of a ZIP by name, in archive order, refusing archives that
/// inflate past [`MAX_UNZIPPED_BYTES`].
fn unzip(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut total: u64 = 0;
    let mut files = Vec::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let size = entry.size();
        total += size;
        if total > MAX_UNZIPPED_BYTES {
            return Err("archive inflates past the limit".to_owned());
        }
        let name = entry.name().to_owned();
        let mut data: Vec<u8> = Vec::new();
        // Bounded by the declared size, so a header understating the real size
        // truncates its entry instead of escaping the limit.
        (&mut entry).take(size).read_to_end(&mut data).map_err(|e| e.to_string())?;
        files.push((name, data));
    }
    Ok(files)
}

fn find_file<'a>(files: &'a [(String, Vec<u8>)], path: &str) -> Option<&'a Vec<u8>> {
    files.iter().find(|(name, _)| name == path).map(|(_, data)| data)
}

/// Extract plain text from a DOCX file buffer.
fn extract_docx_text(buffer: &[u8]) -> String {
    let files = match unzip(buffer) {
        Ok(files) => files,
        Err(_) => return String::new(),
    };
    let xml_bytes = match find_file(&files, "word/document.xml") {
        Some(bytes) => bytes,
        None => return String::new(),
    };
    let xml = decode_utf8(xml_bytes);
    // Preserve paragraph breaks, then strip tags
    let with_breaks = re!(r"<w:p[ >]").replace_all(&xml, "\n<w:p ").into_owned();
    let with_breaks = re!(r"<w:p/>").replace_all(&with_breaks, "\n").into_owned();
    strip_xml_tags(&with_breaks)
}

fn extract_xlsx_text(buffer: &[u8]) -> String {
    xlsx_to_text(buffer).unwrap_or_default()
}

fn extract_pptx_text(buffer: &[u8]) -> String {
    let files = match unzip(buffer) {
        Ok(files) => files,
        Err(_) => return String::new(),
    };
    let slide = re!(r"^ppt/slides/slide\d+\.xml$");
    let mut slide_texts: Vec<String> = Vec::new();
    for (path, bytes) in &files {
        if slide.is_match(path) {
            slide_texts.push(strip_xml_tags(&decode_utf8(bytes)));
        }
    }
    slide_texts.join("\n")
}

/// Extract searchable text from a file buffer. `None` for file types where
/// extraction is not supported (images, video, etc.).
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

// ---------------------------------------------------------------------------
// Dates (shared with `jobs::run_store`)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// XLSX reading
// ---------------------------------------------------------------------------

const BUILTIN_DATE_FORMAT_IDS: &[i64] = &[14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47];
const XLSX_EPOCH_1900: i64 = -2_209_161_600_000; // Date.UTC(1899, 11, 30)
const XLSX_EPOCH_1904: i64 = -2_082_844_800_000; // Date.UTC(1904, 0, 1)

#[derive(Debug, Clone, PartialEq)]
enum XlsxValue {
    Null,
    Str(String),
    Num(f64),
    Bool(bool),
    /// UTC milliseconds.
    Date(i64),
}

impl XlsxValue {
    fn is_blank(&self) -> bool {
        matches!(self, XlsxValue::Null) || matches!(self, XlsxValue::Str(s) if s.is_empty())
    }
}

struct Workbook {
    files: Vec<(String, Vec<u8>)>,
    /// Sheet name in tab order and worksheet part path.
    sheets: Vec<(String, String)>,
    strings: Vec<String>,
    /// Style index: whether it encodes a date or time.
    date_styles: Vec<bool>,
    date1904: bool,
}

/// Reverses XML escaping plus the `_xHHHH_` escapes Excel writes for control chars.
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

/// Attributes of a single start tag, given the text between the name and `>`.
fn attributes(tag_body: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    for caps in re!(r#"([\w:.-]+)\s*=\s*"([^"]*)""#).captures_iter(tag_body) {
        attrs.insert(caps[1].to_owned(), decode_xml(&caps[2]));
    }
    attrs
}

/// `0 -> A`-style column letters to a zero-based index; `None` for a ref we cannot read.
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

fn part_text(files: &[(String, Vec<u8>)], path: &str) -> Option<String> {
    find_file(files, path).map(|bytes| decode_utf8(bytes))
}

/// Resolves a relationship target against the part that declared it.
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

/// Concatenates the `<t>` runs of a shared or inline string, minus phonetics.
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

/// Drops the parts of a format code that are literal text, leaving placeholders.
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

fn parse_workbook(bytes: &[u8]) -> Result<Workbook, String> {
    let files = unzip(bytes)?;
    let workbook_xml = part_text(&files, "xl/workbook.xml")
        .ok_or_else(|| "not an xlsx file: xl/workbook.xml is missing".to_owned())?;

    let mut rels: HashMap<String, String> = HashMap::new();
    let rels_xml = part_text(&files, "xl/_rels/workbook.xml.rels").unwrap_or_default();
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
        // Workbooks written without rels still follow the conventional layout.
        let path = rel_id
            .and_then(|id| rels.get(id))
            .filter(|p| !p.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("xl/worksheets/sheet{number}.xml"));
        sheets.push((name, path));
    }

    let strings = parse_shared_strings(part_text(&files, "xl/sharedStrings.xml").as_deref());
    let date_styles = parse_date_styles(part_text(&files, "xl/styles.xml").as_deref());
    let date1904 = re!(r#"<workbookPr\b[^>]*date1904="(1|true)""#).is_match(&workbook_xml);
    Ok(Workbook { files, sheets, strings, date_styles, date1904 })
}

/// Excel serial to UTC milliseconds. Serials below 61 are shifted by a day
/// because the 1900 system pretends 1900-02-29 existed.
fn serial_to_ms(serial: f64, date1904: bool) -> Option<i64> {
    let epoch = if date1904 {
        XLSX_EPOCH_1904
    } else if serial > 59.0 {
        XLSX_EPOCH_1900
    } else {
        XLSX_EPOCH_1900 + time::DAY_MS
    };
    let ms = (epoch as f64 + serial * time::DAY_MS as f64 + 0.5).floor();
    // `Date` holds +-8.64e15 ms; beyond that `toISOString` throws.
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
        // Error cells (#REF!, #N/A) carry no value we can hand to a consumer.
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

/// Rows of one worksheet with cell dates on and blank rows dropped, padded to
/// the widest row.
fn read_sheet_rows(xml: &str, workbook: &Workbook) -> Vec<Vec<XlsxValue>> {
    let sheet_data = re!(r"<sheetData\b[^>]*>([\s\S]*?)</sheetData>")
        .captures(xml)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_owned()))
        .unwrap_or_default();

    let row_re = re!(r"<row\b([^>]*?)/>|<row\b([^>]*?)>([\s\S]*?)</row>");
    let cell_re = re!(r"<c\b([^>]*?)/>|<c\b([^>]*?)>([\s\S]*?)</c>");

    let mut grid: std::collections::BTreeMap<usize, Vec<XlsxValue>> =
        std::collections::BTreeMap::new();
    let mut width = 0usize;
    let mut next_row = 0usize;

    for row_match in row_re.captures_iter(&sheet_data) {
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
            // Cells are sparse in the file; the gaps become nulls.
            if cells.len() <= column {
                cells.resize(column + 1, XlsxValue::Null);
            }
            cells[column] =
                read_cell(&attrs, cell_match.get(3).map_or("", |m| m.as_str()), workbook);
        }

        width = width.max(cells.len());
        grid.insert(row_index, cells);
    }

    let mut rows = Vec::new();
    for (_, mut cells) in grid {
        cells.resize(width, XlsxValue::Null);
        if cells.iter().all(XlsxValue::is_blank) {
            continue;
        }
        rows.push(cells);
    }
    rows
}

/// Flatten every sheet to plain text, for indexing and search. Cells are
/// tab-separated, rows newline-separated, sheets separated by a blank line.
/// Errors where the TS throws (not an XLSX, unreadable ZIP).
pub fn xlsx_to_text(bytes: &[u8]) -> Result<String, String> {
    let workbook = parse_workbook(bytes)?;
    let mut sheets: Vec<String> = Vec::new();

    for (_, path) in &workbook.sheets {
        let xml = match part_text(&workbook.files, path) {
            Some(xml) => xml,
            None => continue,
        };
        let rows = read_sheet_rows(&xml, &workbook);
        if rows.is_empty() {
            continue;
        }
        let lines: Vec<String> = rows
            .iter()
            .map(|row| {
                let line = row
                    .iter()
                    .map(|value| match value {
                        XlsxValue::Null => String::new(),
                        XlsxValue::Str(s) => s.clone(),
                        XlsxValue::Num(n) => wire::number_to_string(*n),
                        XlsxValue::Bool(b) => b.to_string(),
                        XlsxValue::Date(ms) => time::iso_from_ms(*ms),
                    })
                    .collect::<Vec<String>>()
                    .join("\t");
                line.trim_end().to_owned()
            })
            .collect();
        sheets.push(lines.join("\n"));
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
