import type { AppBundle } from "#extensions/app/bundle.ts";
import { COMMON_ATTRIBUTES, KIT_ELEMENTS } from "#extensions/app/kitElements.ts";
import type { JsModule, ModuleParser } from "#services/services.ts";
import {
  type HtmlAttribute,
  type HtmlNode,
  type HtmlTagNode,
  parseHtml,
  SyntaxKind,
} from "#utils/html.ts";
// @ts-expect-error TypeScript reads the file as a module, whatever the import says.
import runtimeSource from "./runtime.js" with { type: "text" };

type Template = JsModule["templates"][number];

/** Stands for an expression of a template, and cannot occur in one. */
const HOLE = "\uE000";

function lineOf(template: Template, offset: number): number {
  let index = 0;
  let start = 0;
  while (offset > start + template.strings[index]!.length) {
    start += template.strings[index]!.length + HOLE.length;
    index++;
  }
  const before = template.strings[index]!.slice(0, Math.max(0, offset - start));
  return template.lines[index]! + before.split("\n").length - 1;
}

function attributeProblem(
  tag: string,
  { name, value }: HtmlAttribute,
): string | undefined {
  const [prefix, plain] = /^[@.?]/.test(name.value)
    ? [name.value[0], name.value.slice(1)]
    : ["", name.value];
  if (prefix === "@" || COMMON_ATTRIBUTES.has(plain) || /^(aria|data)-/.test(plain)) {
    return;
  }
  const attributes = KIT_ELEMENTS[tag]!;
  if (!Object.hasOwn(attributes, plain)) {
    const known = Object.keys(attributes).join(", ") || "none of its own";
    return `<${tag}> has no attribute "${plain}". It has: ${known}`;
  }
  const allowed = attributes[plain]!;
  const text = value?.value ?? "";
  if (allowed === true || text.includes(HOLE) || allowed.includes(text)) return;
  return `<${tag}> takes ${plain}="${allowed.join("|")}", not "${text}"`;
}

function elementProblems(node: HtmlTagNode): [offset: number, problem: string][] {
  const tag = node.rawName;
  if (!tag.includes("-")) return [];
  const problems: [number, string][] = [];
  if (node.close === null) {
    problems.push([
      node.start,
      `<${tag}> is never closed, so what follows disappears inside it. Write <${tag} …></${tag}>`,
    ]);
  }
  if (!tag.startsWith("v-")) return problems;
  if (!Object.hasOwn(KIT_ELEMENTS, tag)) {
    problems.push([
      node.start,
      `The UI kit has no <${tag}>. It has: ${Object.keys(KIT_ELEMENTS).join(", ")}`,
    ]);
    return problems;
  }
  for (const attribute of node.attributes) {
    const problem = attributeProblem(tag, attribute);
    if (problem) problems.push([attribute.start, problem]);
  }
  return problems;
}

function templateProblems(template: Template): [line: number, problem: string][] {
  const visit = (nodes: HtmlNode[]): [number, string][] =>
    nodes.flatMap((node) =>
      node.type === SyntaxKind.Tag
        ? [...elementProblems(node), ...visit(node.body ?? [])]
        : [],
    );
  return visit(parseHtml(template.strings.join(HOLE))).map(([offset, problem]) => [
    lineOf(template, offset),
    problem,
  ]);
}

/** What would keep an app from working as written, one line per mistake with where it is. */
export async function lintApp(
  bundle: AppBundle,
  parser: ModuleParser,
): Promise<string[]> {
  const problems: string[] = [];
  const parsed = new Map<string, JsModule>();
  for (const [path, source] of Object.entries(bundle.modules)) {
    const result = await parser.parse(source);
    if ("error" in result) problems.push(`${path}: ${result.error}`);
    else parsed.set(path, result);
  }

  const runtime = await parser.parse(runtimeSource);
  if ("error" in runtime) throw new Error(`The app runtime is broken: ${runtime.error}`);

  for (const [path, module] of parsed) {
    for (const { specifier, names } of module.imports) {
      if (specifier === "lit-html") continue;
      if (specifier !== "vektor" && !Object.hasOwn(bundle.modules, specifier)) {
        problems.push(
          `${path}: cannot import "${specifier}". Import from "vektor", or by path in the package: ${Object.keys(bundle.modules).join(", ")}`,
        );
        continue;
      }
      const exports =
        specifier === "vektor" ? runtime.exports : parsed.get(specifier)?.exports;
      for (const name of names) {
        if (!exports || exports.includes(name)) continue;
        problems.push(
          `${path}: "${specifier}" does not export "${name}". It exports: ${exports.join(", ")}`,
        );
      }
    }
    for (const template of module.templates) {
      if (template.tag !== "html") continue;
      for (const [line, problem] of templateProblems(template)) {
        problems.push(`${path}:${line}: ${problem}`);
      }
    }
  }
  return problems;
}
