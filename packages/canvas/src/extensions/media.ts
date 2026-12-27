import { iconMarkup } from "#canvas-lib/icons.ts";
import { canvasPlatform } from "#canvas-lib/platform.ts";
import { animatesImages, drawAnimatedImage } from "#canvas-lib/render/animatedImage.ts";
import { sameOriginMediaUrl } from "#canvas-lib/render/imageSource.ts";
import { cachedImage, loadedImage } from "#canvas-lib/render/images.ts";
import { clipToPath } from "#canvas-lib/render/paths.ts";
import {
  drawImage,
  drawRoundedRect,
  rectQuad,
  type ScreenQuad,
  type TextureCrop,
} from "#canvas-lib/render/primitives.ts";
import { FULL_CROP, imageCrop, shadowReach } from "#canvas-lib/render/shapeGeometry.ts";
import { svgImage } from "#canvas-lib/render/svgImage.ts";
import { drawTextLayout, lineLayout } from "#canvas-lib/render/text.ts";
import { drawVideo } from "#canvas-lib/render/video.ts";
import { type CanvasGpu, parseColor } from "#canvas-lib/render/webgl.ts";
import type {
  CanvasPaintHelpers,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";
import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import { localPointInShape, pointInRotatedShape } from "#canvas-lib/geometry.ts";
import { beginCrop, cropImage, isCropping } from "./crop.ts";
import {
  hitTestOutline,
  outlineHandles,
  outlineProperties,
  shadowOutline,
  shapeOutline,
  strokeOutline,
} from "./outline.ts";
import { shapePlacement, shapeQuad } from "./shapePaint.ts";

const mediaMinSize = { width: 80, height: 60 };

function transformImageUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  if (url.hostname === "unsplash.com" && /^\/photos\/[\w-]+/.test(url.pathname)) {
    const id = url.pathname.split("/")[2];
    return `https://unsplash.com/photos/${id}/download?force=true`;
  }
  if (url.hostname === "images.unsplash.com") return url.href;
  if (
    (url.hostname === "imgur.com" || url.hostname === "www.imgur.com") &&
    /^\/(?!a\/|gallery\/)[\w]+$/.test(url.pathname)
  ) {
    return `https://i.imgur.com/${url.pathname.slice(1)}.jpg`;
  }
  if (url.hostname === "i.imgur.com") return url.href;
  if (
    (url.hostname === "www.pexels.com" || url.hostname === "pexels.com") &&
    url.pathname.startsWith("/photo/")
  ) {
    const match = url.pathname.match(/(\d+)\/?$/);
    if (!match) return url.href;
    return `https://images.pexels.com/photos/${match[1]}/pexels-photo-${match[1]}.jpeg?auto=compress&cs=tinysrgb&w=1260`;
  }
  if (url.hostname === "i.redd.it") return url.href;
  if (url.hostname === "preview.redd.it") {
    const slug = url.pathname.split("/").filter(Boolean)[0] || "";
    const idWithExt = slug.split("-").pop() || slug;
    return `https://i.redd.it/${idWithExt}`;
  }
  if (url.hostname === "upload.wikimedia.org" || url.hostname === "commons.wikimedia.org")
    return url.href;
  if (url.hostname === "pbs.twimg.com") return url.href;
  if (url.hostname.endsWith("staticflickr.com")) return url.href;
  if (url.hostname.endsWith("cdninstagram.com")) return url.href;
  if (/\.(jpe?g|png|webp|tiff?|avif|heic|bmp|gif)(\?.*)?$/i.test(url.pathname))
    return url.href;

  return null;
}

const IMAGE_RESIZE_TIERS = [320, 1280] as const;

function resizeImageUrl(url: string, targetPx: number): string {
  let tier = 0;
  for (const t of IMAGE_RESIZE_TIERS) {
    if (targetPx <= t) {
      tier = t;
      break;
    }
  }
  if (tier === 0) return url;
  return canvasPlatform().files.withTransformParams(url, { w: tier });
}

function parseMediaData(
  data: Record<string, unknown>,
  context: { currentOrigin: string },
) {
  const src = data.src;
  return {
    ...data,
    src:
      typeof src === "string" && src.startsWith("/")
        ? `${context.currentOrigin}${src}`
        : src,
  };
}

function mediaSource(shape: CanvasShape) {
  return typeof shape.data.src === "string" ? shape.data.src : "";
}

function mediaAlt(shape: CanvasShape) {
  return typeof shape.data.alt === "string" ? shape.data.alt : "";
}

function isGifSrc(src: string): boolean {
  return /\.gif($|\?)/i.test(src);
}

function renderedImageUrl(
  src: string,
  width: number,
  scale: number,
  dpr: number,
): string {
  if (width <= 0 || (animatesImages && isGifSrc(src))) return src;
  return resizeImageUrl(src, Math.ceil(width * scale * dpr));
}

function cachedImageFallback(src: string): HTMLImageElement | null {
  for (let index = IMAGE_RESIZE_TIERS.length - 1; index >= 0; index--) {
    const cached = cachedImage(resizeImageUrl(src, IMAGE_RESIZE_TIERS[index]));
    if (cached) return cached;
  }
  return cachedImage(src);
}

export function paintedImageUrl(
  src: string,
  width: number,
  scale: number,
  dpr: number,
): string {
  if (width <= 0 || (animatesImages && isGifSrc(src))) return src;
  const tiered = renderedImageUrl(src, width, scale, dpr);
  if (cachedImage(tiered)) return tiered;
  for (let index = IMAGE_RESIZE_TIERS.length - 1; index >= 0; index--) {
    const tier = resizeImageUrl(src, IMAGE_RESIZE_TIERS[index]);
    if (cachedImage(tier)) return tier;
  }
  return cachedImage(src) ? src : tiered;
}

function paintImage(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const src = mediaSource(shape);
  if (!src || shape.frame.width <= 0 || shape.frame.height <= 0) return;
  const outline = shapeOutline(shape, helpers.scale);
  const { width, height } = shape.frame;
  const crop = imageCrop(shape.data);
  const picture = { width: width / crop.width, height: height / crop.height };
  if (isCropping(shape, helpers.host)) {
    const x = -crop.x * picture.width;
    const y = -crop.y * picture.height;
    const whole = shapeQuad(shape, helpers, x, y, picture.width, picture.height);
    drawPicture(gpu, shape, helpers, picture.width, whole, 0.35);
  }
  shadowOutline(gpu, shape, outline, true);
  const fill = () =>
    drawPicture(
      gpu,
      shape,
      helpers,
      picture.width,
      shapeQuad(shape, helpers, 0, 0, width, height),
      1,
      { x0: crop.x, y0: crop.y, x1: crop.x + crop.width, y1: crop.y + crop.height },
    );
  if (outline.style.kind === "rect" && outline.style.radius === 0) fill();
  else clipToPath(gpu, outline.fill, shape.frame, fill);
  strokeOutline(gpu, shape, outline);
}

/** Draws an image's picture, or the cropped part of it; `width` is that of the whole picture. */
function drawPicture(
  gpu: CanvasGpu,
  shape: CanvasShape,
  helpers: CanvasPaintHelpers,
  width: number,
  quad: ScreenQuad,
  alpha: number,
  crop?: TextureCrop,
) {
  const src = mediaSource(shape);
  if (animatesImages && isGifSrc(src)) {
    if (!drawAnimatedImage(gpu, src, quad, helpers.requestFrame, alpha, crop)) {
      drawRoundedRect(gpu, quad, { fill: [0.5, 0.5, 0.5, 0.15] });
    }
    return;
  }

  const tieredSrc = renderedImageUrl(src, width, helpers.scale, helpers.dpr);
  const processed = helpers.host.processedImage(shape, tieredSrc, helpers.invalidate);
  const displayImage =
    processed ?? loadedImage(tieredSrc, helpers.invalidate) ?? cachedImageFallback(src);
  if (displayImage) drawImage(gpu, displayImage, quad, alpha, crop);
  else drawRoundedRect(gpu, quad, { fill: [0.5, 0.5, 0.5, 0.15] });
}

function paintVideo(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const src = mediaSource(shape);
  if (!src || shape.frame.width <= 0 || shape.frame.height <= 0) return;
  const quad = shapeQuad(shape, helpers, 0, 0, shape.frame.width, shape.frame.height);
  drawRoundedRect(gpu, quad, { fill: parseColor(helpers.color("--canvas-image-bg")) });
  drawVideo(gpu, src, quad, helpers.requestFrame);
}

function hitBody(shape: CanvasShape, world: { x: number; y: number }) {
  return pointInRotatedShape(world, shape.frame) ? "body" : null;
}

export const CanvasImage = CanvasElement.create({
  name: "image",

  addOptions() {
    return { size: { width: 240, height: 150 }, minSize: mediaMinSize };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: "transparent" },
      data: { text: "" },
    };
  },

  addRender() {
    return {
      paint: paintImage,
      overflow: shadowReach,
      hitTest: hitTestOutline,
      cursor: () => null,
    };
  },

  addBehavior() {
    return {
      transform: { move: true, resize: "box" as const, rotate: true, aspectLocked: true },
    };
  },

  addEvents() {
    return { doubleClick: (shape, host) => beginCrop(shape, host) };
  },

  addEditing() {
    // Further in than on other shapes, clear of the edges that drag the crop.
    return { handles: (shape) => outlineHandles(shape, 26) };
  },

  addProperties() {
    return outlineProperties("transparent");
  },

  contextMenu(shape, host) {
    const crop = {
      id: "crop",
      label: "Crop",
      icon: iconMarkup("crop"),
      run: () => beginCrop(shape, host),
    };
    const { width, height } = imageCrop(shape.data);
    if (width === 1 && height === 1) return [crop];
    return [
      crop,
      {
        id: "reset-crop",
        label: "Reset crop",
        icon: iconMarkup("reset-crop"),
        inEditor: true,
        run: () => cropImage(shape, FULL_CROP, host),
      },
    ];
  },

  parseData: parseMediaData,

  addInput() {
    return {
      paste: {
        priority: 60,
        handle: (event, context) => {
          const originalUrl = context.data?.getData("text/plain").trim() ?? "";
          const fetchUrl = transformImageUrl(originalUrl);
          if (!fetchUrl) return false;
          event.preventDefault();
          context.command("insert-image-url", {
            fetchUrl,
            originalUrl,
            at: context.at(),
          });
          return true;
        },
      },
    };
  },
});

export const CanvasVideo = CanvasElement.create({
  name: "video",

  addOptions() {
    return { size: { width: 240, height: 150 }, minSize: mediaMinSize };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: "#000000" },
      data: { text: "" },
    };
  },

  addRender() {
    return { paint: paintVideo, hitTest: hitBody };
  },

  addBehavior() {
    return {
      transform: { move: true, resize: "box" as const, rotate: true, aspectLocked: true },
    };
  },

  parseData: parseMediaData,
});

export const CanvasAudio = CanvasElement.create({
  name: "audio",

  addOptions() {
    return { size: { width: 320, height: 54 }, minSize: { width: 220, height: 54 } };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: "transparent" },
      data: { text: "" },
    };
  },

  addRender() {
    return {
      paint: paintAudio,
      hitTest: (shape: CanvasShape, world: { x: number; y: number }) => {
        const local = localPointInShape(shape.frame, world);
        if (local.x < 0 || local.y < 0) return null;
        if (local.x > shape.frame.width || local.y > shape.frame.height) return null;
        if (local.x < AUDIO_GRIP) return "grip";
        return local.x < AUDIO_BAR_LEFT ? "play" : "seek";
      },
      cursor: (_shape: CanvasShape, region: string) =>
        region === "grip" ? "move" : "pointer",
    };
  },

  addBehavior() {
    return { transform: { move: true, resize: "none" as const, rotate: false } };
  },

  addEvents() {
    return {
      click: (
        shape: CanvasShape,
        _host: unknown,
        hit: { region: string; local: CanvasPoint },
      ) => {
        const audio = audioFor(mediaSource(shape));
        if (hit.region === "play") {
          if (audio.paused) void audio.play();
          else audio.pause();
        }
        if (hit.region === "seek" && Number.isFinite(audio.duration)) {
          const track = shape.frame.width - AUDIO_BAR_LEFT - 12;
          const at = Math.min(1, Math.max(0, (hit.local.x - AUDIO_BAR_LEFT) / track));
          audio.currentTime = at * audio.duration;
        }
      },
    };
  },

  parseData: parseMediaData,
});

const AUDIO_GRIP = 16;
const AUDIO_BAR_LEFT = 130;
const PLAY_ICON =
  '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M4 2.5v11l9-5.5z"/></svg>';
const PAUSE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="currentColor" d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z"/></svg>';

const audioElements = new Map<string, HTMLAudioElement>();
const audioRepaints = new WeakMap<HTMLAudioElement, () => void>();

function audioFor(src: string): HTMLAudioElement {
  let audio = audioElements.get(src);
  if (!audio) {
    const created = new Audio(sameOriginMediaUrl(src));
    created.preload = "metadata";
    for (const event of ["loadedmetadata", "play", "pause", "ended", "seeked"]) {
      created.addEventListener(event, () => audioRepaints.get(created)?.());
    }
    audioElements.set(src, created);
    audio = created;
  }
  return audio;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function paintAudio(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const src = mediaSource(shape);
  const audio = audioFor(src);
  const { width, height } = shape.frame;
  const box = (x: number, y: number, w: number, h: number) =>
    shapeQuad(shape, helpers, x, y, w, h);
  const muted = helpers.color("--canvas-muted");
  drawRoundedRect(gpu, box(0, 0, width, height), {
    radius: 6 * helpers.scale,
    fill: parseColor(helpers.color("--canvas-toolbar-bg")),
    stroke: parseColor(helpers.color("--canvas-doc-divider")),
    strokeWidth: helpers.scale,
  });
  const dot = parseColor(muted);
  for (let y = 6; y < height - 4; y += 4) {
    for (const x of [6, 10]) {
      drawRoundedRect(gpu, box(x, y, 1.5, 1.5), {
        radius: helpers.scale,
        fill: dot,
        alpha: 0.6,
      });
    }
  }
  const pixels = helpers.scale * helpers.dpr;
  const icon = svgImage(
    audio.paused ? PLAY_ICON : PAUSE_ICON,
    helpers.color("--canvas-text"),
    16 * pixels,
    helpers.invalidate,
  );
  if (icon) drawImage(gpu, icon, box(AUDIO_GRIP + 12, height / 2 - 8, 16, 16));
  const time = lineLayout(
    `${formatTime(audio.currentTime)} / ${formatTime(audio.duration)}`,
    { face: "regular", size: 12, color: muted },
    helpers.invalidate,
  );
  if (time) {
    drawTextLayout(
      gpu,
      time,
      shapePlacement(shape, helpers, {
        x: AUDIO_GRIP + 38,
        y: (height - time.height) / 2,
      }),
    );
  }
  const track = width - AUDIO_BAR_LEFT - 12;
  const progress = Number.isFinite(audio.duration)
    ? audio.currentTime / audio.duration
    : 0;
  drawRoundedRect(gpu, box(AUDIO_BAR_LEFT, height / 2 - 2, track, 4), {
    radius: 2 * helpers.scale,
    fill: parseColor(helpers.color("--canvas-handle-bg")),
  });
  drawRoundedRect(gpu, box(AUDIO_BAR_LEFT, height / 2 - 2, track * progress, 4), {
    radius: 2 * helpers.scale,
    fill: parseColor(helpers.color("--canvas-doc-accent")),
  });
  audioRepaints.set(audio, helpers.invalidate);
  if (!audio.paused) helpers.requestFrame();
}

export function mediaFilesFromList(files: FileList | File[]) {
  return Array.from(files).filter((file) => canvasPlatform().files.isMediaFile(file));
}

export function mediaFilesFromDataTransfer(
  data: DataTransfer | null | undefined,
): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (files.length === 0) {
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  const seen = new Set<string>();
  return mediaFilesFromList(
    files.filter((file) => {
      const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

export type CanvasUploader = (
  file: File,
  target: { spaceId: string; documentId?: string },
) => Promise<{ url: string }>;

export interface MediaUploadOptions {
  spaceId: string;
  documentId?: string;
  uploadFile: CanvasUploader;
}

export async function uploadMediaFile(
  file: File,
  options: MediaUploadOptions,
): Promise<string> {
  const result = await options.uploadFile(file, {
    spaceId: options.spaceId,
    documentId: options.documentId,
  });
  return canvasPlatform().files.toAbsoluteUploadUrl(result.url);
}

export async function imageFileFromUrl(fetchUrl: string, originalUrl: string) {
  const response = await fetch(fetchUrl);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) throw new Error("URL did not return an image");
  const blob = await response.blob();
  const name = new URL(originalUrl).pathname.split("/").pop() || "image";
  return new File([blob], name, { type: blob.type });
}

function imageSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () =>
      resolve({
        width: image.naturalWidth || 320,
        height: image.naturalHeight || 220,
      });
    image.onerror = () => resolve({ width: 320, height: 220 });
    image.src = src;
  });
}

function videoSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () =>
      resolve({
        width: video.videoWidth || 320,
        height: video.videoHeight || 220,
      });
    video.onerror = () => resolve({ width: 320, height: 220 });
    video.src = src;
  });
}

function fitMediaSize(width: number, height: number) {
  const maxWidth = 480;
  const maxHeight = 360;
  const scale = Math.min(
    1,
    maxWidth / Math.max(1, width),
    maxHeight / Math.max(1, height),
  );
  return {
    width: Math.max(mediaMinSize.width, Math.round(width * scale)),
    height: Math.max(mediaMinSize.height, Math.round(height * scale)),
  };
}

export async function createUploadedMediaShape(
  file: File,
  at: { x: number; y: number },
  options: MediaUploadOptions,
): Promise<CanvasShape | null> {
  const type = canvasPlatform().files.mediaTypeForFile(file);
  if (!type) return null;

  const src = await uploadMediaFile(file, options);
  let size = CanvasAudio.defaults.size;
  if (type !== "audio") {
    const natural = await (type === "video" ? videoSize(src) : imageSize(src));
    size = fitMediaSize(natural.width, natural.height);
  }
  return createMediaShape({
    type,
    at,
    size,
    src,
    alt: file.name,
  });
}

export function createMediaShape(params: {
  type: "image" | "video" | "audio";
  at: { x: number; y: number };
  size: { width: number; height: number };
  src: string;
  alt?: string;
  origin?: "center" | "top-left";
}): CanvasShape {
  const definition =
    params.type === "video"
      ? CanvasVideo
      : params.type === "audio"
        ? CanvasAudio
        : CanvasImage;
  const origin = params.origin ?? "center";
  return {
    id: `shape-${crypto.randomUUID()}`,
    type: params.type,
    frame: {
      x: Math.round(
        origin === "center" ? params.at.x - params.size.width / 2 : params.at.x,
      ),
      y: Math.round(
        origin === "center" ? params.at.y - params.size.height / 2 : params.at.y,
      ),
      width: params.size.width,
      height: params.size.height,
      rotation: 0,
    },
    style: { ...definition.defaults.style },
    data: { ...definition.defaults.data, src: params.src, alt: params.alt },
    updatedAt: Date.now(),
  };
}
