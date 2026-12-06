import type { JSX } from "solid-js";
import { ssr } from "solid-js/web";

export function raw(html: string): JSX.Element {
  return ssr([html]) as unknown as JSX.Element;
}
