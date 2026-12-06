//! Header-only image dimension sniffing. Port of `server/src/files/imageDimensions.ts`.
//!
//! Pure byte parsing, deliberately free of any image decoder: the upload path
//! calls this with bytes it already holds, and everything that later wants a
//! stored file's dimensions reads them off the `file` row instead.

use futures::StreamExt;

use crate::blob::{BlobStore, ByteRange};
use crate::Result;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct ImageDimensions {
    pub width: u32,
    pub height: u32,
}

/// Extensions [`read_image_dimensions`] can actually read. SVG is an image with
/// no pixel header, so it is deliberately absent.
pub const DIMENSION_READABLE_EXTENSIONS: &[&str] = &["png", "gif", "jpg", "jpeg", "webp"];

const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

fn u16_be(b: &[u8], at: usize) -> u32 {
    u16::from_be_bytes([b[at], b[at + 1]]) as u32
}

fn u16_le(b: &[u8], at: usize) -> u32 {
    u16::from_le_bytes([b[at], b[at + 1]]) as u32
}

fn u24_le(b: &[u8], at: usize) -> u32 {
    b[at] as u32 | (b[at + 1] as u32) << 8 | (b[at + 2] as u32) << 16
}

fn u24_be(b: &[u8], at: usize) -> u32 {
    (b[at] as u32) << 16 | (b[at + 1] as u32) << 8 | b[at + 2] as u32
}

/// Read pixel dimensions from an image's header bytes. `None` for unknown formats.
pub fn read_image_dimensions(buffer: &[u8]) -> Option<ImageDimensions> {
    let len = buffer.len();

    // PNG: dimensions are the first two fields in the IHDR chunk.
    if len >= 24 && buffer[0..8] == PNG_SIGNATURE {
        return Some(ImageDimensions {
            width: u32::from_be_bytes([buffer[16], buffer[17], buffer[18], buffer[19]]),
            height: u32::from_be_bytes([buffer[20], buffer[21], buffer[22], buffer[23]]),
        });
    }

    // GIF: logical screen width and height.
    if len >= 10 && &buffer[0..3] == b"GIF" {
        return Some(ImageDimensions { width: u16_le(buffer, 6), height: u16_le(buffer, 8) });
    }

    // JPEG: scan markers until a start-of-frame segment provides dimensions.
    if len >= 4 && buffer[0] == 0xff && buffer[1] == 0xd8 {
        let mut offset: usize = 2;
        while offset + 8 < len {
            if buffer[offset] != 0xff {
                offset += 1;
                continue;
            }
            let marker = buffer[offset + 1];
            if marker == 0xd8 || marker == 0xd9 {
                offset += 2;
                continue;
            }
            let segment_length = u16_be(buffer, offset + 2) as usize;
            if segment_length < 2 || offset + segment_length + 2 > len {
                break;
            }
            let is_start_of_frame = (0xc0..=0xc3).contains(&marker)
                || (0xc5..=0xc7).contains(&marker)
                || (0xc9..=0xcb).contains(&marker)
                || (0xcd..=0xcf).contains(&marker);
            if is_start_of_frame {
                return Some(ImageDimensions {
                    width: u16_be(buffer, offset + 7),
                    height: u16_be(buffer, offset + 5),
                });
            }
            offset += segment_length + 2;
        }
    }

    // WebP: a RIFF container whose first chunk encodes dimensions differently per
    // variant: lossy (VP8 ), lossless (VP8L), or extended (VP8X).
    if len >= 30 && &buffer[0..4] == b"RIFF" && &buffer[8..12] == b"WEBP" {
        let chunk = &buffer[12..16];

        // Lossy: 3-byte frame tag, a 0x9d012a start code, then 14-bit dimensions.
        if chunk == b"VP8 " && u24_be(buffer, 23) == 0x9d012a {
            return Some(ImageDimensions {
                width: u16_le(buffer, 26) & 0x3fff,
                height: u16_le(buffer, 28) & 0x3fff,
            });
        }

        // Lossless: 0x2f signature, then two 14-bit minus-one fields.
        if chunk == b"VP8L" && buffer[20] == 0x2f {
            let bits = u32::from_le_bytes([buffer[21], buffer[22], buffer[23], buffer[24]]);
            return Some(ImageDimensions {
                width: (bits & 0x3fff) + 1,
                height: ((bits >> 14) & 0x3fff) + 1,
            });
        }

        // Extended: 24-bit, minus-one canvas dimensions.
        if chunk == b"VP8X" {
            return Some(ImageDimensions {
                width: 1 + u24_le(buffer, 24),
                height: 1 + u24_le(buffer, 27),
            });
        }
    }

    None
}

/// How much of a stored file to sample when looking for its dimensions.
///
/// PNG, GIF and WebP declare theirs in the first 30 bytes. JPEG's dimensions
/// follow whatever EXIF and ICC segments the camera wrote, so 64 KiB is read to
/// get past them while staying a fixed cost against a file of any size.
const IMAGE_HEADER_BYTES: u64 = 64 * 1024;

/// Dimensions of a stored image, read from its first bytes rather than all of
/// them. `None` for a format with no pixel header, and for a JPEG whose metadata
/// runs past the sample.
pub async fn read_stored_image_dimensions(
    storage: &dyn BlobStore,
    space_id: &str,
    key: &str,
) -> Result<Option<ImageDimensions>> {
    let extension = key.rsplit('.').next().unwrap_or("").to_lowercase();
    if !DIMENSION_READABLE_EXTENSIONS.contains(&extension.as_str()) {
        return Ok(None);
    }

    let range = ByteRange { start: 0, end: IMAGE_HEADER_BYTES - 1 };
    let mut stream = match storage.read_stream(space_id, key, Some(range)).await? {
        Some(stream) => stream,
        None => return Ok(None),
    };

    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk?);
    }
    Ok(read_image_dimensions(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dims(w: u32, h: u32) -> Option<ImageDimensions> {
        Some(ImageDimensions { width: w, height: h })
    }

    #[test]
    fn png() {
        let mut b = PNG_SIGNATURE.to_vec();
        b.extend_from_slice(&[0, 0, 0, 13]);
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&640u32.to_be_bytes());
        b.extend_from_slice(&480u32.to_be_bytes());
        assert_eq!(read_image_dimensions(&b), dims(640, 480));
        // Truncated before the height field.
        assert_eq!(read_image_dimensions(&b[..23]), None);
    }

    #[test]
    fn gif() {
        let mut b = b"GIF89a".to_vec();
        b.extend_from_slice(&300u16.to_le_bytes());
        b.extend_from_slice(&200u16.to_le_bytes());
        assert_eq!(read_image_dimensions(&b), dims(300, 200));
    }

    #[test]
    fn jpeg_skips_app_segments_to_sof() {
        let mut b = vec![0xff, 0xd8];
        // APP0 segment of length 16 (2 length bytes + 14 payload).
        b.extend_from_slice(&[0xff, 0xe0, 0x00, 0x10]);
        b.extend_from_slice(&[0u8; 14]);
        // SOF0: length 17, precision, height, width.
        b.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
        b.extend_from_slice(&768u16.to_be_bytes());
        b.extend_from_slice(&1024u16.to_be_bytes());
        b.extend_from_slice(&[0u8; 12]);
        assert_eq!(read_image_dimensions(&b), dims(1024, 768));
    }

    #[test]
    fn jpeg_truncated_segment_is_unknown() {
        let mut b = vec![0xff, 0xd8, 0xff, 0xe1, 0x10, 0x00];
        b.extend_from_slice(&[0u8; 10]);
        assert_eq!(read_image_dimensions(&b), None);
    }

    fn riff(chunk: &[u8; 4]) -> Vec<u8> {
        let mut b = b"RIFF".to_vec();
        b.extend_from_slice(&[0, 0, 0, 0]);
        b.extend_from_slice(b"WEBP");
        b.extend_from_slice(chunk);
        b.extend_from_slice(&[0, 0, 0, 0]); // chunk size, bytes 16..20
        b
    }

    #[test]
    fn webp_lossy() {
        let mut b = riff(b"VP8 ");
        b.extend_from_slice(&[0, 0, 0]); // 20..23 frame tag
        b.extend_from_slice(&[0x9d, 0x01, 0x2a]); // 23..26 start code
        b.extend_from_slice(&(800u16 | 0x4000).to_le_bytes()); // scale bits masked off
        b.extend_from_slice(&600u16.to_le_bytes());
        assert_eq!(b.len(), 30);
        assert_eq!(read_image_dimensions(&b), dims(800, 600));
    }

    #[test]
    fn webp_lossless() {
        let mut b = riff(b"VP8L");
        b.push(0x2f); // 20
        let bits: u32 = (99) | (49 << 14);
        b.extend_from_slice(&bits.to_le_bytes()); // 21..25
        b.extend_from_slice(&[0u8; 5]);
        assert_eq!(b.len(), 30);
        assert_eq!(read_image_dimensions(&b), dims(100, 50));
    }

    #[test]
    fn webp_extended() {
        let mut b = riff(b"VP8X");
        b.extend_from_slice(&[0, 0, 0, 0]); // 20..24 flags
        b.extend_from_slice(&[0x1f, 0x03, 0x00]); // width - 1 = 799
        b.extend_from_slice(&[0x57, 0x02, 0x00]); // height - 1 = 599
        assert_eq!(b.len(), 30);
        assert_eq!(read_image_dimensions(&b), dims(800, 600));
    }

    #[test]
    fn unknown_formats() {
        assert_eq!(read_image_dimensions(b""), None);
        assert_eq!(read_image_dimensions(b"<svg></svg>"), None);
        assert_eq!(read_image_dimensions(&[0u8; 64]), None);
    }
}
