export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg"];
export const VIDEO_EXTENSIONS = ["mp4", "webm", "mov", "m4v", "avi", "mkv", "ogv", "ogg"];
export const VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-msvideo",
  "video/x-matroska",
  "video/ogg",
];
export const AUDIO_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "flac", "oga", "opus"];
export const AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/aac",
  "audio/flac",
  "audio/ogg",
  "audio/opus",
];

export const MODEL_EXTENSIONS = ["obj", "gltf", "glb"];

function extensionOf(file: File): string {
  return file.name.split(".").pop()?.toLowerCase() ?? "";
}

export function isModelFile(file: File): boolean {
  return MODEL_EXTENSIONS.includes(extensionOf(file));
}

export function isModelSource(value: string | undefined): boolean {
  const ext = (value ?? "").split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? "";
  return MODEL_EXTENSIONS.includes(ext);
}

export function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return IMAGE_EXTENSIONS.includes(extensionOf(file));
}

export function isVideoFile(file: File): boolean {
  if (file.type.startsWith("video/")) return true;
  if (VIDEO_MIME_TYPES.includes(file.type)) return true;
  return VIDEO_EXTENSIONS.includes(extensionOf(file));
}

export function isAudioFile(file: File): boolean {
  if (file.type.startsWith("audio/")) return true;
  if (AUDIO_MIME_TYPES.includes(file.type)) return true;
  return AUDIO_EXTENSIONS.includes(extensionOf(file));
}

export function isMediaFile(file: File): boolean {
  return isVideoFile(file) || isImageFile(file) || isAudioFile(file);
}

export function isMediaExtension(extension: string | undefined): boolean {
  if (!extension) return false;
  const ext = extension.toLowerCase();
  return (
    IMAGE_EXTENSIONS.includes(ext) ||
    VIDEO_EXTENSIONS.includes(ext) ||
    AUDIO_EXTENSIONS.includes(ext)
  );
}

export function mediaTypeForFile(file: File): "image" | "video" | "audio" | null {
  if (file.type.startsWith("audio/")) return "audio";
  if (isVideoFile(file)) return "video";
  if (isImageFile(file)) return "image";
  if (isAudioFile(file)) return "audio";
  return null;
}

export function toAbsoluteUploadUrl(url: string): string {
  if (!url) return url;
  return url.startsWith("/") ? `${window.location.origin}${url}` : url;
}

export const MIME_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  obj: "model/obj",
};

export function mimeTypeForExtension(extension: string | undefined): string {
  return (extension && MIME_TYPES[extension.toLowerCase()]) || "application/octet-stream";
}

const WEB_MIME_TYPES: Record<string, string> = {
  ...MIME_TYPES,
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "application/javascript",
  mjs: "application/javascript",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  wasm: "application/wasm",
};

export function webMimeTypeForPath(path: string): string {
  const name = path.split("/").pop() ?? "";
  const extension = name.includes(".") ? name.split(".").pop()?.toLowerCase() : undefined;
  return (extension && WEB_MIME_TYPES[extension]) || "application/octet-stream";
}
