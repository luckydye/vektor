import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface UploadRow {
  key: string;
  url: string;
  name: string;
  mimeType: string | null;
}

export class UploadStore {
  private readonly rowsByKey = new Map<string, UploadRow>();
  readonly skipped: string[] = [];

  constructor(
    private readonly root: string,
    private readonly spaceId: string,
    private readonly maxBytes: number,
  ) {}

  add(bytes: Uint8Array, filename: string): string | null {
    if (bytes.byteLength > this.maxBytes) {
      this.skipped.push(`${filename} (${(bytes.byteLength / 1e6).toFixed(1)} MB)`);
      return null;
    }

    const hash = createHash("sha256").update(bytes).digest("hex");
    const extension = filename.split(".").pop()?.toLowerCase() ?? "bin";
    const key = `${hash.slice(0, 2)}/${hash}.${/^[a-z0-9]{1,12}$/.test(extension) ? extension : "bin"}`;
    const url = `/api/v1/spaces/${this.spaceId}/uploads/${key}`;

    const existing = this.rowsByKey.get(key);
    if (existing) return existing.url;

    const target = join(this.root, key);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    this.rowsByKey.set(key, {
      key,
      url,
      name: filename,
      mimeType: Bun.file(filename).type || null,
    });
    return url;
  }

  get size(): number {
    return this.rowsByKey.size;
  }

  rows(): UploadRow[] {
    return [...this.rowsByKey.values()];
  }
}
