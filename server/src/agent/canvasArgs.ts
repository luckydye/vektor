/**
 * Incrementally parses a streamed `edit_canvas` tool-call argument object:
 * `{"documentId": "...", "operations": [{...}, {...}], "check": true}`.
 *
 * Complete operations are yielded as soon as their closing brace arrives, so
 * the canvas can be edited while the model is still writing the rest of the
 * argument JSON.
 */
export class CanvasArgsParser {
  private text = "";
  private documentId: string | null = null;
  private documentIdDone = false;
  private arrayStarted = false;
  private arrayDone = false;
  private arrayCursor = 0;
  private emitted = 0;

  constructor(
    private readonly handlers: {
      onDocumentId?: (documentId: string) => void;
      onOperation?: (operation: unknown, index: number) => void;
    },
  ) {}

  get raw(): string {
    return this.text;
  }

  get parsedCount(): number {
    return this.emitted;
  }

  push(delta: string): void {
    if (!delta) return;
    this.text += delta;
    this.drain();
  }

  finish(): void {
    this.drain();
  }

  private drain(): void {
    this.readDocumentId();
    if (!this.arrayStarted) {
      const match = /"operations"\s*:\s*\[/.exec(this.text);
      if (!match) return;
      this.arrayStarted = true;
      this.arrayCursor = (match.index ?? 0) + match[0].length;
    }
    while (!this.arrayDone) {
      while (this.arrayCursor < this.text.length) {
        const char = this.text[this.arrayCursor];
        if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === ",") {
          this.arrayCursor++;
          continue;
        }
        break;
      }
      if (this.arrayCursor >= this.text.length) return;
      if (this.text[this.arrayCursor] === "]") {
        this.arrayDone = true;
        this.arrayCursor++;
        return;
      }
      const end = this.scanValue(this.arrayCursor);
      if (end === null) return;
      const raw = this.text.slice(this.arrayCursor, end);
      this.arrayCursor = end;
      let operation: unknown;
      try {
        operation = JSON.parse(raw) as unknown;
      } catch {
        // The full value is present, so malformed JSON is not a partial-write
        // problem; stop here and let the normal tool execution report it.
        this.arrayDone = true;
        return;
      }
      const index = this.emitted++;
      this.handlers.onOperation?.(operation, index);
    }
  }

  private readDocumentId(): void {
    if (this.documentIdDone) return;
    const match = /"documentId"\s*:\s*"/.exec(this.text);
    if (!match) return;
    const start = (match.index ?? 0) + match[0].length - 1;
    const end = this.scanString(start);
    if (end === null) return;
    try {
      const value = JSON.parse(this.text.slice(start, end)) as unknown;
      if (typeof value !== "string" || !value) return;
      this.documentId = value;
      this.documentIdDone = true;
      this.handlers.onDocumentId?.(value);
    } catch {
      this.documentIdDone = true;
    }
  }

  private scanString(start: number): number | null {
    let escaped = false;
    for (let i = start + 1; i < this.text.length; i++) {
      const char = this.text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') return i + 1;
    }
    return null;
  }

  private scanValue(start: number): number | null {
    const first = this.text[start];
    if (first === '"') return this.scanString(start);
    if (first === "{" || first === "[") {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < this.text.length; i++) {
        const char = this.text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') {
          inString = true;
          continue;
        }
        if (char === "{" || char === "[") depth++;
        else if (char === "}" || char === "]") {
          depth--;
          if (depth === 0) return i + 1;
        }
      }
      return null;
    }
    // Primitive value: wait for a delimiter or the end of the text.
    for (let i = start; i < this.text.length; i++) {
      const char = this.text[i];
      if (char === "," || char === "]" || char === "}" || /\s/.test(char)) {
        return i;
      }
    }
    return null;
  }
}
