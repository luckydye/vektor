import {
  decodeHtmlEntities,
  type HtmlNode,
  type HtmlTagNode,
  SyntaxKind,
} from "#utils/html.ts";
import type { SpecElement } from "./specs.ts";

export class TagElement implements SpecElement {
  readonly tag: string;
  private declarations: Map<string, string> | null = null;

  constructor(readonly node: HtmlTagNode) {
    this.tag = node.name.toLowerCase();
  }

  attr(name: string): string | null {
    for (const attribute of this.node.attributes ?? []) {
      if (attribute.name.value.toLowerCase() !== name) continue;
      return decodeHtmlEntities(attribute.value?.value ?? "");
    }
    return null;
  }

  style(property: string): string {
    this.declarations ??= parseStyle(this.attr("style") ?? "");
    return this.declarations.get(property) ?? "";
  }

  text(): string {
    return textContent(this.node.body ?? []);
  }

  children(): SpecElement[] {
    return (this.node.body ?? [])
      .filter((child): child is HtmlTagNode => child.type === SyntaxKind.Tag)
      .map((child) => new TagElement(child));
  }
}

export class AttrsElement implements SpecElement {
  private declarations: Map<string, string> | null = null;

  constructor(
    readonly tag: string,
    private readonly attrs: Record<string, string | number | null | undefined>,
  ) {}

  attr(name: string): string | null {
    const value = this.attrs[name];
    return value === null || value === undefined ? null : String(value);
  }

  style(property: string): string {
    this.declarations ??= parseStyle(this.attr("style") ?? "");
    return this.declarations.get(property) ?? "";
  }

  text(): string {
    return "";
  }

  children(): SpecElement[] {
    return [];
  }
}

export function parseStyle(value: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const declaration of value.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator < 0) continue;
    const property = declaration.slice(0, separator).trim().toLowerCase();
    if (property) declarations.set(property, declaration.slice(separator + 1).trim());
  }
  return declarations;
}

export function textContent(nodes: HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) {
      out += decodeHtmlEntities(node.value);
    } else if (node.type === SyntaxKind.Tag) {
      out += textContent(node.body ?? []);
    }
  }
  return out;
}
