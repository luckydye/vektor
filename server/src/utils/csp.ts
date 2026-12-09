export const APP_CSP = [
  "default-src 'self'",
  // `blob:` is what `AudioWorklet.addModule` uses for the inline dictation worklet.
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://platform.twitter.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss: ws:",
  "font-src 'self' data:",
  "object-src 'none'",
  "frame-src 'self' https://platform.twitter.com https://syndication.twitter.com https://embed.figma.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "manifest-src 'self'",
  "worker-src 'self' blob:",
  "media-src 'self' data: blob:",
].join("; ");

const INLINE_SAFE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "mp4",
  "webm",
  "mov",
  "m4v",
  "ogv",
  "pdf",
  "txt",
  "md",
  "csv",
  "json",
]);

const SERVED_FILE_CSP = "default-src 'none'; sandbox; base-uri 'none'";

function filenameParams(filename: string): string {
  const cleaned = filename.replace(/[\r\n\0]/g, "").trim();
  if (!cleaned) return "";

  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(cleaned);
  return `; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function contentDisposition(
  extension: string | undefined,
  filename?: string | null,
): string {
  const type =
    extension && INLINE_SAFE_EXTENSIONS.has(extension.toLowerCase())
      ? "inline"
      : "attachment";
  return filename ? `${type}${filenameParams(filename)}` : type;
}

export const EXTENSION_ASSET_CSP = "sandbox allow-scripts allow-popups allow-forms";

export const EXTENSION_ASSET_CSP_SCRIPT: string | null = null;

export function servedFileSecurityHeaders(
  extension: string | undefined,
  filename?: string | null,
): Record<string, string> {
  return {
    "Content-Disposition": contentDisposition(extension, filename),
    "Content-Security-Policy": SERVED_FILE_CSP,
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
  };
}
