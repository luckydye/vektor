import { escapeHtml } from "#utils/html.ts";

type PrismModule = typeof import("prismjs");
type Grammar = PrismModule["languages"][string];
type PrismToken = {
  type: string;
  content: string | PrismToken | Array<string | PrismToken>;
  alias?: string | string[];
};

let prismPromise: Promise<PrismModule> | null = null;
let prism: PrismModule | null = null;

function loadPrism(): Promise<PrismModule> {
  if (!prismPromise) {
    prismPromise = (async () => {
      const globalScope = window as typeof window & { Prism?: { manual?: boolean } };
      globalScope.Prism = { ...globalScope.Prism, manual: true };
      const module = await import("prismjs");
      prism = module.default ?? (globalScope.Prism as unknown as PrismModule);
      return prism;
    })();
  }
  return prismPromise;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  dotnet: "csharp",
  dockerfile: "docker",
  golang: "go",
  htm: "markup",
  html: "markup",
  js: "javascript",
  jsonc: "json",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  mjs: "javascript",
  cjs: "javascript",
  objectivec: "c",
  plaintext: "",
  plain: "",
  ps1: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  "sh-session": "shell-session",
  shellsession: "shell-session",
  svg: "markup",
  text: "",
  txt: "",
  ts: "typescript",
  vue: "markup",
  webmanifest: "json",
  xml: "markup",
  yml: "yaml",
  zsh: "bash",
};

const CORE_LANGUAGES = new Set(["clike", "css", "javascript", "markup"]);

const LANGUAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  bash: () => import("prismjs/components/prism-bash.js"),
  c: () => loadWith("clike", () => import("prismjs/components/prism-c.js")),
  cpp: () => loadWith("c", () => import("prismjs/components/prism-cpp.js")),
  csharp: () => loadWith("clike", () => import("prismjs/components/prism-csharp.js")),
  diff: () => import("prismjs/components/prism-diff.js"),
  docker: () => import("prismjs/components/prism-docker.js"),
  git: () => import("prismjs/components/prism-git.js"),
  go: () => loadWith("clike", () => import("prismjs/components/prism-go.js")),
  graphql: () => import("prismjs/components/prism-graphql.js"),
  hcl: () => import("prismjs/components/prism-hcl.js"),
  ini: () => import("prismjs/components/prism-ini.js"),
  java: () => loadWith("clike", () => import("prismjs/components/prism-java.js")),
  json: () => import("prismjs/components/prism-json.js"),
  json5: () => loadWith("json", () => import("prismjs/components/prism-json5.js")),
  jsx: () => loadWith("javascript", () => import("prismjs/components/prism-jsx.js")),
  kotlin: () => loadWith("clike", () => import("prismjs/components/prism-kotlin.js")),
  less: () => loadWith("css", () => import("prismjs/components/prism-less.js")),
  lua: () => import("prismjs/components/prism-lua.js"),
  markdown: () =>
    loadWith("markup", () => import("prismjs/components/prism-markdown.js")),
  nginx: () => import("prismjs/components/prism-nginx.js"),
  php: () =>
    loadWith("markup-templating", () => import("prismjs/components/prism-php.js")),
  "markup-templating": () => import("prismjs/components/prism-markup-templating.js"),
  powershell: () => import("prismjs/components/prism-powershell.js"),
  protobuf: () => loadWith("clike", () => import("prismjs/components/prism-protobuf.js")),
  python: () => import("prismjs/components/prism-python.js"),
  r: () => import("prismjs/components/prism-r.js"),
  regex: () => import("prismjs/components/prism-regex.js"),
  ruby: () => loadWith("clike", () => import("prismjs/components/prism-ruby.js")),
  rust: () => import("prismjs/components/prism-rust.js"),
  scala: () => loadWith("java", () => import("prismjs/components/prism-scala.js")),
  scss: () => loadWith("css", () => import("prismjs/components/prism-scss.js")),
  "shell-session": () =>
    loadWith("bash", () => import("prismjs/components/prism-shell-session.js")),
  sql: () => import("prismjs/components/prism-sql.js"),
  swift: () => import("prismjs/components/prism-swift.js"),
  toml: () => import("prismjs/components/prism-toml.js"),
  tsx: async () => {
    await ensureLanguage("jsx");
    return loadWith("typescript", () => import("prismjs/components/prism-tsx.js"));
  },
  typescript: () =>
    loadWith("javascript", () => import("prismjs/components/prism-typescript.js")),
  yaml: () => import("prismjs/components/prism-yaml.js"),
};

async function loadWith(dependency: string, load: () => Promise<unknown>) {
  await ensureLanguage(dependency);
  return load();
}

export function normalizeLanguage(language: unknown): string | null {
  if (typeof language !== "string") return null;
  const name = language.trim().toLowerCase();
  if (!name) return null;
  const resolved = name in LANGUAGE_ALIASES ? LANGUAGE_ALIASES[name] : name;
  if (!resolved) return null;
  if (CORE_LANGUAGES.has(resolved) || resolved in LANGUAGE_LOADERS) return resolved;
  return null;
}

const languagePromises = new Map<string, Promise<Grammar | null>>();

export function ensureLanguage(language: string): Promise<Grammar | null> {
  const cached = languagePromises.get(language);
  if (cached) return cached;

  const pending = (async () => {
    const instance = await loadPrism();
    if (instance.languages[language]) return instance.languages[language];

    const load = LANGUAGE_LOADERS[language];
    if (!load) return null;

    try {
      await load();
    } catch (error) {
      console.error(`Failed to load Prism grammar "${language}"`, error);
      return null;
    }
    return instance.languages[language] ?? null;
  })();

  languagePromises.set(language, pending);
  return pending;
}

export function grammarFor(language: string): Grammar | null {
  return prism?.languages[language] ?? null;
}

export function highlightToHtml(code: string, language: string): string {
  const instance = prism;
  const grammar = grammarFor(language);
  if (!instance || !grammar) return escapeHtml(code);

  try {
    return instance.highlight(code, grammar, language);
  } catch (error) {
    console.error(`Prism failed to highlight "${language}"`, error);
    return escapeHtml(code);
  }
}

export type CodeTokenRange = {
  from: number;
  to: number;
  className: string;
};

export function tokenRanges(
  code: string,
  grammar: Grammar,
  language: string,
): CodeTokenRange[] {
  const instance = prism;
  if (!instance) return [];

  const ranges: CodeTokenRange[] = [];
  let stream: Array<string | PrismToken>;
  try {
    stream = instance.tokenize(code, grammar) as Array<string | PrismToken>;
  } catch (error) {
    console.error(`Prism failed to tokenize "${language}"`, error);
    return [];
  }

  collectRanges(stream, 0, ranges);
  return ranges;
}

function collectRanges(
  stream: Array<string | PrismToken>,
  start: number,
  ranges: CodeTokenRange[],
): number {
  let offset = start;
  for (const item of stream) {
    if (typeof item === "string") {
      offset += item.length;
      continue;
    }

    const classes = ["token", item.type];
    if (typeof item.alias === "string") classes.push(item.alias);
    else if (Array.isArray(item.alias)) classes.push(...item.alias);

    const length = contentLength(item.content);
    ranges.push({ from: offset, to: offset + length, className: classes.join(" ") });

    if (typeof item.content === "string") {
      offset += item.content.length;
    } else {
      const children = Array.isArray(item.content) ? item.content : [item.content];
      offset = collectRanges(children, offset, ranges);
    }
  }
  return offset;
}

function contentLength(
  content: string | PrismToken | Array<string | PrismToken>,
): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const item of content) total += contentLength(item);
    return total;
  }
  return contentLength(content.content);
}

export async function highlightStaticCodeBlocks(root: ParentNode): Promise<void> {
  const blocks = Array.from(
    root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]'),
  );
  if (blocks.length === 0) return;

  const languages = new Map<HTMLElement, string>();
  for (const block of blocks) {
    const raw = Array.from(block.classList)
      .find((name) => name.startsWith("language-"))
      ?.slice("language-".length);
    const language = normalizeLanguage(raw);
    if (language) languages.set(block, language);
  }
  if (languages.size === 0) return;

  await Promise.all([...new Set(languages.values())].map(ensureLanguage));

  for (const [block, language] of languages) {
    if (!block.isConnected) continue;
    if (!grammarFor(language)) continue;
    block.innerHTML = highlightToHtml(block.textContent ?? "", language);
  }
}
