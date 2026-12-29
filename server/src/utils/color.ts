export function hexToHsl(color: string): [number, number, number] {
  const hex = color.replace("#", "");
  const r = parseInt(hex.substring(0, 2), 16);
  const g = parseInt(hex.substring(2, 4), 16);
  const b = parseInt(hex.substring(4, 6), 16);
  return rgbToHsl(r, g, b);
}

export function hslToHex(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return `#${componentToHex(r)}${componentToHex(g)}${componentToHex(b)}`;
}

export function generateColorPalette(baseColor: string): Record<string, string> {
  const [h, s] = hexToHsl(baseColor);

  const palette: Record<string, string> = {};

  const stops = [
    { key: "10", lightness: 95 },
    { key: "50", lightness: 90 },
    { key: "100", lightness: 85 },
    { key: "200", lightness: 75 },
    { key: "300", lightness: 65 },
    { key: "400", lightness: 55 },
    { key: "500", lightness: 45 },
    { key: "600", lightness: 35 },
    { key: "700", lightness: 25 },
    { key: "800", lightness: 18 },
    { key: "900", lightness: 12 },
    { key: "950", lightness: 7 },
  ];

  for (const stop of stops) {
    palette[stop.key] = hslToHex(h, s, stop.lightness / 100);
  }

  return palette;
}

function generateDarkColorPalette(baseColor: string): Record<string, string> {
  const [h, s] = hexToHsl(baseColor);

  const palette: Record<string, string> = {};

  const stops = [
    { key: "10", lightness: 12, saturation: s * 0.6 },
    { key: "50", lightness: 16, saturation: s * 0.65 },
    { key: "100", lightness: 20, saturation: s * 0.7 },
    { key: "200", lightness: 28, saturation: s * 0.75 },
    { key: "300", lightness: 32, saturation: s * 0.85 },
    { key: "400", lightness: 38, saturation: s * 0.9 },
    { key: "500", lightness: 44, saturation: Math.min(1, s * 0.95) },
    { key: "600", lightness: 50, saturation: Math.min(1, s * 0.95) },
    { key: "700", lightness: 68, saturation: s },
    { key: "800", lightness: 85, saturation: s },
    { key: "900", lightness: 90, saturation: s * 0.95 },
    { key: "950", lightness: 95, saturation: s * 0.9 },
  ];

  for (const stop of stops) {
    palette[stop.key] = hslToHex(h, stop.saturation, stop.lightness / 100);
  }

  return palette;
}

function hexToRgba(color: string, alpha: number): string {
  const hex = color.replace("#", "");
  const channel = (i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `rgba(${channel(0)}, ${channel(2)}, ${channel(4)}, ${alpha})`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);

    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }
  }

  return [h * 360, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h /= 360;

  let r: number, g: number, b: number;

  if (s === 0) {
    r = g = b = l;
  } else {
    const hue2rgb = (p: number, q: number, t: number) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };

    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;

    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }

  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function componentToHex(c: number): string {
  const hex = c.toString(16);
  return hex.length === 1 ? `0${hex}` : hex;
}

export function generatePaletteCss(baseColor: string) {
  const light = generateColorPalette(baseColor);
  const dark = generateDarkColorPalette(baseColor);

  const declare = (prefix: string, palette: Record<string, string>) =>
    Object.entries(palette)
      .map(([key, value]) => `--color-${prefix}-${key}: ${value};`)
      .join("\n  ");

  // Neutral surfaces stay fixed; the brand colour only drives the accent and
  // a whisper of tint for hover and selection states.
  return {
    light: [
      `--color-accent: ${light[500]};`,
      `--color-accent-hover: ${light[600]};`,
      `--color-accent-text: ${light[700]};`,
      `--color-accent-soft: ${light[50]};`,
      `--color-accent-softer: ${light[10]};`,
      `--color-accent-line: ${light[200]};`,
      `--color-ink-on-accent: ${getTextColor(light[500])};`,
      `--color-surface-hover: ${hexToRgba(baseColor, 0.05)};`,
      `--color-surface-selected: ${hexToRgba(baseColor, 0.09)};`,
      `--color-surface-active: ${hexToRgba(baseColor, 0.14)};`,
      declare("primary", light),
    ].join("\n  "),
    dark: [
      `--color-accent: ${dark[500]};`,
      `--color-accent-hover: ${dark[600]};`,
      `--color-accent-text: ${dark[700]};`,
      `--color-accent-soft: ${dark[50]};`,
      `--color-accent-softer: ${dark[10]};`,
      `--color-accent-line: ${dark[200]};`,
      `--color-ink-on-accent: ${getTextColor(dark[500])};`,
      `--color-surface-hover: ${hexToRgba(dark[600], 0.08)};`,
      `--color-surface-selected: ${hexToRgba(dark[600], 0.14)};`,
      `--color-surface-active: ${hexToRgba(dark[600], 0.2)};`,
      declare("primary", dark),
    ].join("\n  "),
  };
}

export function getTextColor(bgColor: string | undefined) {
  if (!bgColor) {
    return "#1F2937";
  }

  const hex = bgColor.replace("#", "");
  const r = parseInt(hex.substr(0, 2), 16);
  const g = parseInt(hex.substr(2, 2), 16);
  const b = parseInt(hex.substr(4, 2), 16);
  const brightness = (r * 299 + g * 587 + b * 114) / 1000;

  return brightness > 165 ? "#1F2937" : "#FFFFFF";
}

export const PRESET_COLORS = [
  "#4ECDC4",
  "#5B8DEF",
  "#9B7EDE",
  "#E8746C",
  "#E8A34C",
  "#6BBF59",
  "#E87BA8",
  "#7A8899",
];

export const TRANSPARENT_COLOR = "transparent";

export function isCategoryColor(value: string | null): value is string {
  return value === TRANSPARENT_COLOR || isHexColor(value);
}

export function isHexColor(value: string | null): value is string {
  return /^#[0-9a-f]{6}$/i.test(value ?? "");
}

export function brandTextColor(color: string | undefined): string | undefined {
  if (!color || !isHexColor(color)) return undefined;

  const [hue, saturation] = hexToHsl(color);
  return hslToHex(hue, saturation, 0.35);
}
