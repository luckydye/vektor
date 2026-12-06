export type WorkflowInputKind = "text" | "file" | "document";

export interface WorkflowInputField {
  name: string;
  required: boolean;
  kind: WorkflowInputKind;
}

const DOCUMENT_INPUT = /doc(ument)?id$/i;
const FILE_INPUT = /^file$|[_-]file$|[a-z0-9]File$/;

export function workflowInputKind(name: string): WorkflowInputKind {
  if (DOCUMENT_INPUT.test(name)) return "document";
  if (FILE_INPUT.test(name)) return "file";
  return "text";
}

function stripComments(code: string): string {
  let out = "";
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    if (char === '"' || char === "'" || char === "`") {
      out += char;
      index++;
      while (index < code.length) {
        if (code[index] === "\\") {
          out += code.slice(index, index + 2);
          index += 2;
          continue;
        }
        out += code[index];
        index++;
        if (code[index - 1] === char) break;
      }
      continue;
    }
    if (char === "/" && code[index + 1] === "/") {
      while (index < code.length && code[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && code[index + 1] === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) {
        index++;
      }
      index += 2;
      continue;
    }
    out += char;
    index++;
  }
  return out;
}

const DOT_ACCESS = /\binput\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/g;
const BRACKET_ACCESS = /\binput\s*(?:\?\.)?\[\s*(["'`])([^"'`]+)\1\s*\]/g;
const DESTRUCTURING = /(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*input\b/g;

const FALLBACK_AFTER = /^\s*(?:\?\?|\|\|)/;

function splitPatternEntries(pattern: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  let quote = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      entries.push(pattern.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(pattern.slice(start));
  return entries;
}

export function parseWorkflowInputFields(code: string): WorkflowInputField[] {
  const source = stripComments(code);
  const fields = new Map<string, { name: string; required: boolean; at: number }>();

  const record = (name: string, required: boolean, at: number) => {
    const existing = fields.get(name);
    if (!existing) {
      fields.set(name, { name, required, at });
      return;
    }
    existing.required = existing.required && required;
    existing.at = Math.min(existing.at, at);
  };

  for (const match of source.matchAll(DOT_ACCESS)) {
    const at = match.index ?? 0;
    record(match[1], !FALLBACK_AFTER.test(source.slice(at + match[0].length)), at);
  }

  for (const match of source.matchAll(BRACKET_ACCESS)) {
    const at = match.index ?? 0;
    record(match[2], !FALLBACK_AFTER.test(source.slice(at + match[0].length)), at);
  }

  for (const match of source.matchAll(DESTRUCTURING)) {
    for (const entry of splitPatternEntries(match[1])) {
      const trimmed = entry.trim();
      if (!trimmed || trimmed.startsWith("...")) continue;
      const name = trimmed.split(/[:=]/)[0].trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      record(name, !trimmed.includes("="), match.index ?? 0);
    }
  }

  return [...fields.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ name, required }) => ({ name, required, kind: workflowInputKind(name) }));
}
