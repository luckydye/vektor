import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import {
  COVER_VERTEX,
  createRenderTexture,
  deleteRenderTexture,
  gaussianBlur,
  type Region,
  type RenderTexture,
} from "./blur.ts";
import { clipToPath } from "./paths.ts";
import { type FillPath, polygonBounds } from "./vector.ts";
import {
  type CanvasGpu,
  flushPending,
  multisampleFramebuffer,
  resumePass,
  useProgram,
} from "./webgl.ts";

/** Standard deviation, in texels, up to which a level is blurred without halving it again. */
const LEVEL_SIGMA = 4;

const BACKDROP_FRAGMENT = `
uniform sampler2D u_image;
uniform float u_shrink;
uniform vec4 u_region;
out vec4 outColor;
void main() {
  vec2 at = clamp(gl_FragCoord.xy / u_shrink, u_region.xy + 0.5, u_region.zw - 0.5);
  outColor = texture(u_image, at / vec2(textureSize(u_image, 0)));
}
`;

function blurTarget(gpu: CanvasGpu, name: string, level: number): RenderTexture {
  const { canvas } = gpu;
  const { named } = gpu.resources;
  const key = `backdrop-${name}-${level}`;
  const width = Math.max(1, canvas.width >> level);
  const height = Math.max(1, canvas.height >> level);
  const known = named.get(key) as RenderTexture | undefined;
  if (known?.width === width && known.height === height) return known;
  if (known) deleteRenderTexture(gpu, known);
  const target = createRenderTexture(gpu, width, height, "color");
  named.set(key, target);
  return target;
}

/** The pixels around the path that its blur reads, on whole texels of the smallest level. */
function sampledRegion(
  gpu: CanvasGpu,
  path: FillPath,
  at: CanvasPoint,
  margin: number,
  shrink: number,
): Region | null {
  const { transform, screen, dpr } = gpu.view;
  const width = Math.round(screen.width * dpr);
  const height = Math.round(screen.height * dpr);
  const bounds = polygonBounds(path.rings);
  const left = ((bounds.x + at.x) * transform.scale + transform.dx) * dpr;
  const top = ((bounds.y + at.y) * transform.scale + transform.dy) * dpr;
  const right = left + bounds.width * transform.scale * dpr;
  const bottom = top + bounds.height * transform.scale * dpr;
  if (!(right > 0 && bottom > 0 && left < width && top < height)) return null;

  const { originY } = gpu;
  const first = (value: number, limit: number) =>
    Math.max(Math.floor(value / shrink), Math.ceil(limit / shrink)) * shrink;
  const last = (value: number, limit: number) =>
    Math.min(Math.ceil(value / shrink), Math.floor(limit / shrink)) * shrink;
  return [
    first(left - margin, 0),
    first(originY + height - bottom - margin, originY),
    last(right + margin, width),
    last(originY + height - top + margin, originY + height),
  ];
}

/** Blurs what is already painted inside the path moved by `at`; `sigma` is in world units, as in CSS `blur()`. */
export function blurBackdrop(
  gpu: CanvasGpu,
  path: FillPath,
  at: CanvasPoint,
  sigma: number,
) {
  const { gl, view } = gpu;
  const width = Math.max(1, Math.round(view.screen.width * view.dpr));
  const height = Math.max(1, Math.round(view.screen.height * view.dpr));
  // A blur wider than the view has nothing more to read.
  const deviation = Math.min(
    sigma * view.transform.scale * view.dpr,
    Math.min(width, height) / 4,
  );
  if (deviation < 0.25) return;
  const level = Math.max(0, Math.ceil(Math.log2(deviation / LEVEL_SIGMA)));
  const shrink = 2 ** level;
  const region = sampledRegion(gpu, path, at, deviation * 3, shrink);
  if (!region) return;

  flushPending(gpu);
  gl.disable(gl.SCISSOR_TEST);
  gl.disable(gl.BLEND);
  gl.activeTexture(gl.TEXTURE0);

  let source = multisampleFramebuffer(gpu);
  let from = region;
  for (let step = 0; step <= level; step++) {
    const { framebuffer } = blurTarget(gpu, "level", step);
    const to = region.map((edge) => edge / 2 ** step) as unknown as Region;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer);
    // Halving with a linear filter averages exactly four texels.
    gl.blitFramebuffer(
      ...from,
      ...to,
      gl.COLOR_BUFFER_BIT,
      step === 0 ? gl.NEAREST : gl.LINEAR,
    );
    source = framebuffer;
    from = to;
  }

  const result = blurTarget(gpu, "level", level);
  const scratch = blurTarget(gpu, "scratch", level);
  const [x0, y0, x1, y1] = from;
  gaussianBlur(gpu, result, scratch, from, deviation / shrink);
  gl.enable(gl.BLEND);
  resumePass(gpu);
  gl.blendFunc(gl.ONE, gl.ZERO);
  clipToPath(gpu, path, at, () => {
    const program = useProgram(gpu, "backdrop", COVER_VERTEX, BACKDROP_FRAGMENT);
    gl.uniform1i(program.uniform("u_image"), 0);
    gl.uniform1f(program.uniform("u_shrink"), shrink);
    gl.uniform4f(program.uniform("u_region"), x0, y0, x1, y1);
    gl.bindTexture(gl.TEXTURE_2D, result.texture);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  });
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
}
