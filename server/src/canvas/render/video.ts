import { sameOriginMediaUrl } from "#canvas/render/imageSource.ts";
import { drawTexture, type ScreenQuad } from "#canvas/render/primitives.ts";
import type { CanvasGpu } from "#canvas/render/webgl.ts";

interface VideoStream {
  video: HTMLVideoElement;
  frame: number;
  paintedAt: number;
  pauseTimer: ReturnType<typeof setTimeout> | null;
  waiting: Set<() => void>;
  failed: boolean;
}

const streams = new Map<string, VideoStream>();

function streamFor(src: string): VideoStream {
  const existing = streams.get(src);
  if (existing) return existing;
  const video = document.createElement("video");
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.autoplay = true;
  video.src = sameOriginMediaUrl(src);
  const stream: VideoStream = {
    video,
    frame: 0,
    paintedAt: 0,
    pauseTimer: null,
    waiting: new Set(),
    failed: false,
  };
  video.addEventListener("error", () => {
    stream.failed = true;
    for (const invalidate of stream.waiting) invalidate();
  });
  const onFrame = () => {
    stream.frame++;
    for (const invalidate of stream.waiting) invalidate();
    stream.waiting.clear();
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
  streams.set(src, stream);
  return stream;
}

function play(stream: VideoStream) {
  stream.video.play().catch((error: unknown) => {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (error instanceof DOMException && error.name === "NotSupportedError") {
      stream.failed = true;
      return;
    }
    throw error;
  });
}

export function videoFailed(src: string): boolean {
  return streams.get(src)?.failed === true;
}

function pauseWhenIdle(stream: VideoStream, delay: number) {
  stream.pauseTimer = setTimeout(() => {
    const idle = performance.now() - stream.paintedAt;
    if (idle < 1000) return pauseWhenIdle(stream, 1000 - idle);
    stream.pauseTimer = null;
    stream.video.pause();
  }, delay);
}

export function streamTexture(
  gpu: CanvasGpu,
  owner: object,
  source: TexImageSource,
  revision: number,
): WebGLTexture {
  const { gl } = gpu;
  let entry = gpu.resources.objects.get(owner) as
    | { texture: WebGLTexture; revision: number }
    | undefined;
  if (!entry) {
    const texture = gl.createTexture();
    if (!texture) throw new Error("createTexture failed");
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    entry = { texture, revision: Number.NaN };
    gpu.resources.objects.set(owner, entry);
  }
  if (entry.revision !== revision) {
    gl.bindTexture(gl.TEXTURE_2D, entry.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    entry.revision = revision;
  }
  return entry.texture;
}

export function containQuad(quad: ScreenQuad, width: number, height: number): ScreenQuad {
  const boxWidth = Math.hypot(quad.axisX.x, quad.axisX.y);
  const boxHeight = Math.hypot(quad.axisY.x, quad.axisY.y);
  const scale = Math.min(boxWidth / width, boxHeight / height);
  const fx = (width * scale) / boxWidth;
  const fy = (height * scale) / boxHeight;
  return {
    origin: {
      x: quad.origin.x + (quad.axisX.x * (1 - fx) + quad.axisY.x * (1 - fy)) / 2,
      y: quad.origin.y + (quad.axisX.y * (1 - fx) + quad.axisY.y * (1 - fy)) / 2,
    },
    axisX: { x: quad.axisX.x * fx, y: quad.axisX.y * fx },
    axisY: { x: quad.axisY.x * fy, y: quad.axisY.y * fy },
  };
}

export function drawVideo(
  gpu: CanvasGpu,
  src: string,
  quad: ScreenQuad,
  invalidate: () => void,
): boolean {
  const stream = streamFor(src);
  const { video } = stream;
  if (stream.failed) return false;
  stream.paintedAt = performance.now();
  stream.waiting.add(invalidate);
  if (video.paused) play(stream);
  if (!stream.pauseTimer) pauseWhenIdle(stream, 1000);
  if (stream.frame === 0 || video.videoWidth === 0 || video.videoHeight === 0)
    return false;
  drawTexture(
    gpu,
    streamTexture(gpu, video, video, stream.frame),
    containQuad(quad, video.videoWidth, video.videoHeight),
  );
  return true;
}
