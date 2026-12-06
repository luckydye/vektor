use image::{DynamicImage, GenericImageView, ImageDecoder, ImageFormat, ImageReader, Rgb, RgbImage};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::io::Cursor;

#[napi(object)]
pub struct TransformOptions {
    pub w: u32,
    pub h: u32,
    pub format: String,
    pub quality: u32,
}

#[napi(object)]
pub struct Metadata {
    pub width: u32,
    pub height: u32,
    pub format: String,
}

fn format_name(f: ImageFormat) -> &'static str {
    match f {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        _ => "unknown",
    }
}

fn err(msg: impl ToString) -> napi::Error {
    napi::Error::from_reason(msg.to_string())
}

fn decode(bytes: &[u8]) -> napi::Result<DynamicImage> {
    let mut decoder = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(err)?
        .into_decoder()
        .map_err(err)?;
    let orientation = decoder.orientation().map_err(err)?;
    let mut img = DynamicImage::from_decoder(decoder).map_err(err)?;
    img.apply_orientation(orientation);
    Ok(img)
}

#[napi]
pub fn metadata(input: Buffer) -> napi::Result<Metadata> {
    let bytes: &[u8] = &input;
    let fmt = image::guess_format(bytes).map_err(err)?;
    let img = decode(bytes)?;
    let (width, height) = img.dimensions();
    Ok(Metadata {
        width,
        height,
        format: format_name(fmt).to_string(),
    })
}

#[napi]
pub fn transform(input: Buffer, opts: TransformOptions) -> napi::Result<Buffer> {
    let bytes: &[u8] = &input;
    let src_fmt = image::guess_format(bytes).ok();
    let mut img = decode(bytes)?;

    if opts.w > 0 || opts.h > 0 {
        let (ow, oh) = img.dimensions();
        let sw = if opts.w > 0 {
            opts.w as f64 / ow as f64
        } else {
            f64::INFINITY
        };
        let sh = if opts.h > 0 {
            opts.h as f64 / oh as f64
        } else {
            f64::INFINITY
        };
        let scale = sw.min(sh).min(1.0);
        if scale < 1.0 {
            let nw = ((ow as f64 * scale).round() as u32).max(1);
            let nh = ((oh as f64 * scale).round() as u32).max(1);
            img = img.resize_exact(nw, nh, image::imageops::FilterType::Lanczos3);
        }
    }

    let quality = opts.quality.clamp(1, 100) as u8;
    let target = if opts.format.is_empty() {
        src_fmt.unwrap_or(ImageFormat::Png)
    } else {
        match opts.format.as_str() {
            "webp" => ImageFormat::WebP,
            "jpeg" => ImageFormat::Jpeg,
            "png" => ImageFormat::Png,
            other => return Err(err(format!("unsupported output format: {other}"))),
        }
    };

    Ok(encode(&img, target, quality)?.into())
}

#[napi]
pub fn encode_solid(
    width: u32,
    height: u32,
    r: u8,
    g: u8,
    b: u8,
    format: String,
    quality: u32,
) -> napi::Result<Buffer> {
    let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb([r, g, b])));
    let fmt = match format.as_str() {
        "png" => ImageFormat::Png,
        "jpeg" => ImageFormat::Jpeg,
        "webp" => ImageFormat::WebP,
        "gif" => ImageFormat::Gif,
        other => return Err(err(format!("unsupported format: {other}"))),
    };
    Ok(encode(&img, fmt, quality.clamp(1, 100) as u8)?.into())
}

fn encode(img: &DynamicImage, fmt: ImageFormat, quality: u8) -> napi::Result<Vec<u8>> {
    match fmt {
        ImageFormat::WebP => {
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            let encoder = webp::Encoder::from_rgba(&rgba, w, h);
            Ok(encoder.encode(quality as f32).to_vec())
        }
        ImageFormat::Jpeg => {
            let rgb = img.to_rgb8();
            let mut buf = Cursor::new(Vec::new());
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
            enc.encode_image(&rgb).map_err(err)?;
            Ok(buf.into_inner())
        }
        other => {
            let mut buf = Cursor::new(Vec::new());
            img.write_to(&mut buf, other).map_err(err)?;
            Ok(buf.into_inner())
        }
    }
}
