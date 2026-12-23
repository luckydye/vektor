import { type CanvasGpu, flushPending, useProgram } from "./webgl.ts";

/** Covers the viewport, which selects the pixels to draw. */
export const COVER_VERTEX = `
void main() {
  gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0, 0.0, 1.0);
}
`;

const BLUR_FRAGMENT = `
uniform sampler2D u_image;
uniform vec2 u_axis;
uniform float u_sigma;
uniform vec4 u_region;
out vec4 outColor;
void main() {
  int reach = int(ceil(u_sigma * 3.0));
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int i = -reach; i <= reach; i++) {
    float weight = exp(-0.5 * float(i * i) / (u_sigma * u_sigma));
    vec2 at = clamp(gl_FragCoord.xy + u_axis * float(i), u_region.xy + 0.5, u_region.zw - 0.5);
    sum += texelFetch(u_image, ivec2(at), 0) * weight;
    total += weight;
  }
  outColor = sum / total;
}
`;

export interface RenderTexture {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
}

/** A texture to draw into: colours, or a single channel for a mask. Leaves its framebuffer bound. */
export function createRenderTexture(
  gpu: CanvasGpu,
  width: number,
  height: number,
  content: "color" | "mask",
): RenderTexture {
  const { gl } = gpu;
  const framebuffer = gl.createFramebuffer();
  const texture = gl.createTexture();
  if (!framebuffer || !texture) throw new Error("Render texture allocation failed");
  const mask = content === "mask";
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, mask ? gl.R8 : gl.RGBA8, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0,
  );
  return { framebuffer, texture, width, height };
}

export function deleteRenderTexture(gpu: CanvasGpu, target: RenderTexture) {
  gpu.gl.deleteFramebuffer(target.framebuffer);
  gpu.gl.deleteTexture(target.texture);
}

export type Region = readonly [x0: number, y0: number, x1: number, y1: number];

/** Blurs a region of `target` in place, `sigma` in texels. Blending and scissoring have to be off. */
export function gaussianBlur(
  gpu: CanvasGpu,
  target: RenderTexture,
  scratch: RenderTexture,
  [x0, y0, x1, y1]: Region,
  sigma: number,
) {
  const { gl } = gpu;
  flushPending(gpu);
  const program = useProgram(gpu, "gaussianBlur", COVER_VERTEX, BLUR_FRAGMENT);
  gl.uniform1i(program.uniform("u_image"), 0);
  gl.uniform1f(program.uniform("u_sigma"), sigma);
  gl.uniform4f(program.uniform("u_region"), x0, y0, x1, y1);
  gl.viewport(x0, y0, x1 - x0, y1 - y0);
  gl.activeTexture(gl.TEXTURE0);
  for (const [read, write, x, y] of [
    [target, scratch, 1, 0],
    [scratch, target, 0, 1],
  ] as const) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, write.framebuffer);
    gl.bindTexture(gl.TEXTURE_2D, read.texture);
    gl.uniform2f(program.uniform("u_axis"), x, y);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
