import { stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  CANVAS_OPERATION_SCHEMA,
  inspectModel,
  type ModelViewPreset,
  renderModelPng,
  renderModelSheetPng,
} from "@vektorapp/canvas/server";
import { appOfPrincipal } from "#acl/apps.ts";
import { readJobTokenClaims } from "#acl/jobToken.ts";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import {
  readDecisionCandidates,
  readDecisionModel,
  scoreCandidates,
} from "#agent/decision.ts";
import type { ChatImage } from "#ai/types.ts";
import { isSafeUploadPath, uploadKeyFromUrl } from "#core/native/addon.ts";
import type { ChatSessionSummary, StoredChatMessage } from "#core/types.ts";
import type { JobDefinition } from "#extensions/manifest.ts";
import { mimeTypeForExtension } from "#files/fileTypes.ts";
import type { PdfReader } from "#files/pdf.ts";
import type { RunnerTarget } from "#runners/contract.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { readWorkflowRunLogLines } from "#utils/workflowRunLogs.ts";

type McpTool = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
};

type ToolImage = {
  kind: "image";
  mediaType: ChatImage["mediaType"];
  data: string;
  key: string;
  description: string;
  /** Structured metadata returned alongside the image, for results that are more than a picture. */
  meta?: unknown;
};

export function isToolImage(value: unknown): value is ToolImage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "image"
  );
}

export interface ToolWorkspace {
  /** Write bytes under a workspace-relative path; returns the path to reference. */
  writeFile(path: string, bytes: Buffer): Promise<string>;
}

export function toolWorkspace(
  fs: {
    resolvePath(base: string, path: string): string;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    writeFile(path: string, content: Uint8Array): Promise<void>;
  },
  getCwd: () => string,
): ToolWorkspace {
  return {
    writeFile: async (path, bytes) => {
      const target = fs.resolvePath(getCwd(), path);
      const directory = target.slice(0, target.lastIndexOf("/"));
      if (directory) {
        await fs.mkdir(directory, { recursive: true });
      }
      await fs.writeFile(target, bytes);
      return target;
    },
  };
}

export type AgentSpace = { id: string; name: string; jobToken: string };

/** What the phone's assistant overlay saw behind it: visible text and a screenshot. */
export type ScreenContext = {
  text?: string;
  image?: { mediaType: ChatImage["mediaType"]; data: string };
};

type VektorApiConfig = {
  apiUrl: string;
  spaceId: string;
  jobToken?: string;
  accessToken?: string;
};

export type VektorMcpConfig = VektorApiConfig & {
  fetch: SafeFetch;
  pdf: PdfReader;
  documentId?: string;
  connectedProviders?: string[];
  spaces?: AgentSpace[];
  localFiles?: boolean;
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
};

export function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function expectString(args: Record<string, unknown>, key: string): string;
export function expectString(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): string | undefined;
export function expectString(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || (options.optional && value === "")) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

function expectNumber(args: Record<string, unknown>, key: string): number;
function expectNumber(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): number | undefined;
function expectNumber(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number`);
  }
  return value;
}

function expectObject(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown>;
function expectObject(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): Record<string, unknown> | undefined;
function expectObject(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) {
      continue;
    }
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

async function apiRequest(
  config: VektorApiConfig,
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await apiResponse(config, path, init);
  const text = await response.text();
  if (!text) {
    return null;
  }

  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) {
    return JSON.parse(text);
  }

  return text;
}

function apiHeaders(config: VektorApiConfig, init: RequestInit = {}): Headers {
  const headers = new Headers(init.headers);
  if (config.jobToken) {
    headers.set("X-Job-Token", config.jobToken);
  } else if (config.accessToken) {
    headers.set("Authorization", `Bearer ${config.accessToken}`);
  }
  headers.set("X-Space-Id", config.spaceId);
  headers.set("X-Requested-With", "XMLHttpRequest");
  if (!headers.has("Origin")) {
    headers.set("Origin", new URL(config.apiUrl).origin);
  }
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  return headers;
}

async function apiResponse(
  config: VektorApiConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(new URL(path, config.apiUrl), {
    ...init,
    headers: apiHeaders(config, init),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Vektor API ${response.status} ${response.statusText}: ${text || "empty response"}`,
    );
  }
  return response;
}

export type CanvasLineResponse =
  | { seq: number; ok: true; [key: string]: unknown }
  | { seq: number; ok: false; error: string };

function parseEnvLine(
  state: {
    results: (CanvasLineResponse | undefined)[];
    delivered: number;
    resolveOpen?: () => void;
    rejectOpen?: (error: Error) => void;
    resolveDone?: () => void;
    rejectDone?: (error: Error) => void;
    waiting: Map<
      number,
      { resolve: (value: CanvasLineResponse) => void; reject: (error: Error) => void }
    >;
  },
  payload: Record<string, unknown>,
): void {
  if (payload.event === "open") {
    state.resolveOpen?.();
    state.resolveOpen = undefined;
    return;
  }
  if (payload.event === "error") {
    const error = new Error(String(payload.error ?? "Canvas stream failed"));
    state.rejectOpen?.(error);
    state.rejectDone?.(error);
    for (const waiter of state.waiting.values()) waiter.reject(error);
    state.waiting.clear();
    return;
  }
  if (payload.event === "done") {
    state.resolveDone?.();
    state.resolveDone = undefined;
    return;
  }
  const seq = typeof payload.seq === "number" ? payload.seq : state.delivered;
  state.delivered = Math.max(state.delivered + 1, seq + 1);
  const response = payload as unknown as CanvasLineResponse;
  state.results[seq] = response;
  const waiter = state.waiting.get(seq);
  if (waiter) {
    state.waiting.delete(seq);
    waiter.resolve(response);
  }
}

export class CanvasLineStream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly encoder = new TextEncoder();
  private seq = 0;
  private sendQueue: Promise<void> = Promise.resolve();
  private openPromise: Promise<void>;
  private donePromise: Promise<void>;
  private state: {
    results: (CanvasLineResponse | undefined)[];
    delivered: number;
    resolveOpen?: () => void;
    rejectOpen?: (error: Error) => void;
    resolveDone?: () => void;
    rejectDone?: (error: Error) => void;
    waiting: Map<
      number,
      { resolve: (value: CanvasLineResponse) => void; reject: (error: Error) => void }
    >;
  };
  private failed: Error | null = null;
  private closed = false;

  constructor(
    private readonly config: VektorMcpConfig,
    private readonly documentId: string,
    signal?: AbortSignal,
  ) {
    this.state = { results: [], delivered: 0, waiting: new Map() };
    const responseBody = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.state.resolveOpen = resolve;
      this.state.rejectOpen = reject;
    });
    this.donePromise = new Promise<void>((resolve, reject) => {
      this.state.resolveDone = resolve;
      this.state.rejectDone = reject;
    });
    this.openPromise.catch(() => {});
    this.donePromise.catch(() => {});
    const url = `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/canvas/lines`;
    const started = (async () => {
      const response = await fetch(new URL(url, config.apiUrl), {
        method: "POST",
        headers: apiHeaders(config, {
          headers: {
            "Content-Type": "application/x-ndjson",
            Accept: "application/x-ndjson",
          },
        }),
        body: responseBody,
        duplex: "half",
        signal,
      } as RequestInit & { duplex: "half" });
      if (!response.ok || !response.body) {
        const text = await response.text();
        throw new Error(
          `Vektor API ${response.status} ${response.statusText}: ${text || "empty response"}`,
        );
      }
      void this.pump(response.body);
      await this.openPromise;
    })();
    started.catch((error) => this.fail(error));
  }

  private fail(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (this.failed) return;
    this.failed = failure;
    this.state.rejectOpen?.(failure);
    this.state.rejectDone?.(failure);
    for (const waiter of this.state.waiting.values()) waiter.reject(failure);
    this.state.waiting.clear();
    if (!this.closed) {
      this.closed = true;
      try {
        this.controller.error(failure);
      } catch {}
    }
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDone = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const payload = JSON.parse(line) as Record<string, unknown>;
            if (payload.event === "done") sawDone = true;
            parseEnvLine(this.state, payload);
          }
          newline = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) {
        const payload = JSON.parse(buffer.trim()) as Record<string, unknown>;
        if (payload.event === "done") sawDone = true;
        parseEnvLine(this.state, payload);
      }
      if (this.state.resolveOpen) {
        const error = new Error("Canvas edit stream closed before opening");
        this.state.rejectOpen?.(error);
        this.state.resolveOpen = undefined;
      }
      if (!sawDone)
        this.state.rejectDone?.(
          new Error("Canvas edit stream ended before the final done event"),
        );
      else this.state.resolveDone?.();
      this.state.resolveDone = undefined;
    } catch (error) {
      this.fail(error);
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }

  apply(operation: unknown): Promise<CanvasLineResponse> {
    const seq = this.seq++;
    const promise = new Promise<CanvasLineResponse>((resolve, reject) => {
      if (this.failed) {
        reject(this.failed);
        return;
      }
      this.state.waiting.set(seq, { resolve, reject });
    });
    this.sendQueue = this.sendQueue
      .then(async () => {
        await this.openPromise;
        if (this.closed) throw this.failed ?? new Error("Canvas edit stream is closed");
        this.controller.enqueue(
          this.encoder.encode(`${JSON.stringify({ seq, operation })}\n`),
        );
      })
      .catch((error) => {
        const waiter = this.state.waiting.get(seq);
        if (waiter) {
          this.state.waiting.delete(seq);
          waiter.reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    return promise;
  }

  cancel(): void {
    this.fail(new Error("Canvas edit stream cancelled"));
  }

  async finish(): Promise<(CanvasLineResponse | undefined)[]> {
    await this.sendQueue;
    if (!this.closed) {
      this.closed = true;
      try {
        this.controller.close();
      } catch {}
    }
    await Promise.all([this.openPromise.catch(() => undefined), this.donePromise]);
    if (this.failed) throw this.failed;
    return this.state.results;
  }

  results(): (CanvasLineResponse | undefined)[] {
    return this.state.results;
  }
}

function jobPrincipal(config: VektorMcpConfig): string | null {
  if (!config.jobToken) return null;
  return readJobTokenClaims(config.jobToken)?.user_id ?? null;
}

function botChannelOf(config: VektorMcpConfig): string | null {
  const principal = jobPrincipal(config);
  return principal ? channelOfBotPrincipal(principal) : null;
}

function managesBots(config: VektorMcpConfig): boolean {
  const principal = jobPrincipal(config);
  if (!principal) return false;
  return channelOfBotPrincipal(principal) !== null || appOfPrincipal(principal) !== null;
}

export async function listTools(config: VektorMcpConfig): Promise<McpTool[]> {
  const tools = (await listSpaceTools(config)).filter(
    (tool) => !config.allowedTools || config.allowedTools.includes(tool.name),
  );
  if (!config.spaces) return tools;
  return tools.map((tool) => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        space: {
          type: "string",
          description: `Id of the space to act in (default ${config.spaceId}).`,
        },
      },
    },
  }));
}

const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_READ_FILE_BYTES = 25 * 1024 * 1024;
const MAX_READ_IMAGE_BYTES = 20 * 1024 * 1024;
const READ_FILE_PREVIEW_CHARS = 1500;
const VIEWABLE_IMAGE_MEDIA_TYPES: Record<string, ChatImage["mediaType"]> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

async function listSpaceTools(config: VektorMcpConfig): Promise<McpTool[]> {
  return [
    {
      name: "search_documents",
      description:
        "Find documents in the current Vektor space, by text (q), property filters, parent, or any " +
        "combination; at least one is required. Without q it browses: filters pick a document type " +
        '({"key":"_type","value":"database"}), a last-update range ({"key":"_date","value":"week"}) or any ' +
        "property. parentId alone lists a document's children, such as a database's rows. " +
        "Date ranges over properties (e.g. a database's date column) go in filters, not in q. " +
        'Results can include uploaded files (type "file", id is the file path, fileUrl set); read them with read_file.',
      inputSchema: {
        type: "object",
        properties: {
          q: {
            type: "string",
            description: "Search text. Omit to browse by filters or parent.",
          },
          limit: {
            type: "number",
            description:
              "Results per page (default 20): at most 100 with q, 500 without it.",
          },
          cursor: {
            type: "string",
            description:
              "nextCursor returned by a previous search_documents call. Omit for the first page.",
          },
          parentId: {
            type: "string",
            description: "Only direct children of this document, e.g. a database's rows.",
          },
          properties: {
            type: "array",
            items: { type: "string" },
            description:
              'Properties to include for each document, e.g. ["Start","End"]; none are returned without this. Ask only for what the answer needs.',
          },
          filters: {
            type: "array",
            description:
              "All must match. {key, value} matches a property equal to value, ignoring case; a list property matches if any item does; " +
              "null matches any non-empty value. " +
              "{key, from, before} matches a property whose value is a date at or after from and before before; either bound may be omitted. " +
              'Bounds are dates like "2026-09-28" or "2026-09-28T09:00:00+02:00". ' +
              'Reserved keys (value only): "_type" is the document type, "_date" the last update: "today", "week", "month", "older" or "2026-09-01/2026-09-30".',
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                value: { type: ["string", "null"] },
                from: { type: "string" },
                before: { type: "string" },
              },
              required: ["key"],
            },
          },
        },
      },
    },
    {
      name: "read_document",
      description:
        "Read a document by ID or slug. Without rev it returns {document, space} with the live draft, one HTML block per line " +
        "(the line numbers edit_document uses); this needs editor access. A database also returns its columns. " +
        "Output past about 6000 characters is cut in the middle.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          properties: {
            type: "array",
            items: { type: "string" },
            description:
              'Hidden "_"-prefixed properties to include, e.g. ["_schema"]; the others are always returned.',
          },
          rev: {
            type: "number",
            description:
              "Historical revision (1 or higher); returns {revision: {rev, content}}. Omit to read the live draft.",
          },
        },
        required: ["documentId"],
      },
    },
    {
      name: "read_file",
      description:
        'Read an uploaded file by path — the id of a type "file" search_documents result (its fileUrl works ' +
        "too). Saves the bytes into the workspace at uploads/<path> and returns size, MIME type and a short " +
        "text preview; process the file with bash or javascript (grep, unzip, html-to-markdown, …). Images " +
        "return an image result instead. PDFs render the requested page (default 1) as an image — read it — " +
        "and extract the text layer to uploads/<path>.md for the full text; scanned PDFs have no text layer. " +
        "Without a workspace the bytes are returned as base64.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: 'Upload path or fileUrl, e.g. "44/44c9….html".',
          },
          page: {
            type: "number",
            description: "PDF page to render, 1-indexed. Defaults to 1.",
          },
        },
        required: ["path"],
      },
    },
    {
      name: "write_document",
      description:
        "Create or replace a document in the current Vektor space. Omit documentId to create, or provide it to replace the complete stored content (a new revision). Markdown is not converted: send HTML. " +
        'For a canvas, create a new one with type "canvas" and content "{}"; edit existing canvases with edit_canvas.',
      inputSchema: {
        type: "object",
        properties: {
          documentId: {
            type: "string",
            description: "Document ID to update. Omit to create a new document.",
          },
          content: {
            type: "string",
            description:
              "Complete stored content: HTML for ordinary documents and records (sanitized), canvas JSON ({shapes, strokes}) for canvas, script source for workflow.",
          },
          title: { type: "string", description: "Document title (create only)" },
          type: { type: "string", description: "Document type (create only)" },
          parentId: {
            type: "string",
            description:
              'Parent document ID (create only). A database only takes children of type "record".',
          },
        },
        required: ["content"],
      },
    },
    {
      name: "edit_document",
      description:
        "Apply partial edit operations to a document. Edits go through the collaboration channel, so they merge with concurrent changes from other users instead of overwriting them. Line operations (insert/replace/delete) edit HTML/text content by 1-based line numbers; json operations (set/unset/push) edit JSON content via simplified jq paths like .a.b[0].",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Document ID to edit" },
          operations: {
            type: "array",
            description:
              "Applied in order; any failing op rejects the whole batch. " +
              'Line ops (1-based, inclusive, "$" = last line): {op:"insert", line:"5"|"$", content} inserts before line 5 ("$": after the last line), ' +
              '{op:"replace", range:"10:14", content}, {op:"delete", range:"3" or "3:$"}. ' +
              'Regex: {op:"sub", pattern, replacement} (JS regex, flags gs, $1 allowed, replacement defaults to ""; fails if the content is unchanged). ' +
              'JSON ops: {op:"set", path:".a.b[0]", value} (the parent must exist), {op:"unset", path} (must exist), {op:"push", path, value} (onto an existing array).',
            items: { type: "object" },
          },
        },
        required: ["documentId", "operations"],
      },
    },
    {
      name: "read_canvas",
      description:
        "Read a canvas document as {elements, bounds}. Every element has an id, a kind (shape or stroke), a type and flat fields: " +
        "x, y, w, h, rotation, text, fill, stroke, strokeWidth, dash, radius, fontSize, textColor, align, valign, padding; " +
        "arrows use from, to, via, route, label; frames/slides use title, background, clip; ink uses stroke, strokeWidth, opacity, pointCount; pages use documentId, commit, path or src. " +
        "Elements inside a frame name it as `in`. Use these ids and fields with edit_canvas.",
      inputSchema: {
        type: "object",
        properties: { documentId: { type: "string" } },
        required: ["documentId"],
      },
    },
    {
      name: "edit_canvas",
      description:
        "Edit canvas elements with operations applied in order as each operation streams in from your response. " +
        "Each operation is independent: a failing one returns its line error and does not undo earlier operations. " +
        'add creates a shape/text/frame/slide/image/arrow/line or ink (type "ink" with points); patch/update change fields on id/ids using the same flat fields read_canvas returns; ' +
        'type "page" shows live HTML: documentId (a repository) with commit null to follow the latest version, or a commit to pin one; ' +
        "add one page per commit, side by side, to compare versions. " +
        "delete removes ids; front/back reorder; align/distribute arrange elements; diagram/chart lay out generated content. " +
        "Returns {applied, failed, created, warnings, frames, placed, bounds, changed, errors} and by default a rendered preview image of the changed area so you can check your work. " +
        "Fix every error and warning, then look with view_canvas if you need another view.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          operations: { type: "array", items: CANVAS_OPERATION_SCHEMA },
          check: {
            type: "boolean",
            description:
              "Render a preview image of the changed area in the result (default true). Set false only for intermediate bulk edits.",
          },
        },
        required: ["documentId", "operations"],
      },
    },
    {
      name: "view_canvas",
      description:
        "Look at a canvas: renders one element (`element`) or several elements side-by-side (`elements`, unoccluded and labeled with their ids), one frame or slide (`frame`), a world region (`x, y, w, h`), or the whole canvas as an image you can see. " +
        "`ids: true` tags every element with its id. A page is drawn as a card with its title, not as its rendered HTML. Use it to inspect details or check after editing.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          element: {
            type: "string",
            description:
              "Id of a single element to render on its own, unoccluded by other elements.",
          },
          elements: {
            type: "array",
            items: { type: "string" },
            description:
              "Ids of multiple elements to render side-by-side in one unoccluded, labeled grid image.",
          },
          frame: { type: "string", description: "Id of a frame or slide to show." },
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
          ids: { type: "boolean" },
        },
        required: ["documentId"],
      },
    },
    {
      name: "inspect_model",
      description:
        "Inspect, measure, and visually render a 3D model (.glb, .gltf, .obj) by upload URL (`src`) or by canvas element (`documentId` + `elementId`). " +
        "Returns exact 3D bounding box (min, max, size, center, diagonal), surface area, volume, vertex/triangle counts, optional cross-section (`slice`), " +
        "raycast thickness/intersections (`ray`), point-to-point distance (`measure`), and by default a 2x2 multi-angle image (isometric, front, right, top) so you can verify geometry.",
      inputSchema: {
        type: "object",
        properties: {
          src: {
            type: "string",
            description:
              "URL of the 3D model (.glb, .gltf, .obj), e.g. from read_canvas or upload_artifact.",
          },
          documentId: {
            type: "string",
            description:
              "Canvas document id (used with elementId to look up a model's src).",
          },
          elementId: {
            type: "string",
            description: "Id of a model element on the canvas.",
          },
          view: {
            type: "string",
            enum: [
              "sheet",
              "iso",
              "front",
              "back",
              "left",
              "right",
              "top",
              "bottom",
              "none",
            ],
            description:
              'Visual view to render: "sheet" (2x2 iso/front/right/top, default), a single preset view, or "none" for JSON metrics only.',
          },
          projection: {
            type: "string",
            enum: ["perspective", "orthographic"],
            description: "Camera projection for single-angle renders.",
          },
          yaw: { type: "number", description: "Custom camera yaw in radians." },
          pitch: { type: "number", description: "Custom camera pitch in radians." },
          slice: {
            type: "object",
            description:
              "Measure the cross-section bounding box where an axis-aligned plane cuts the mesh.",
            properties: {
              axis: { type: "string", enum: ["x", "y", "z"] },
              at: { type: "number" },
            },
            required: ["axis", "at"],
          },
          ray: {
            type: "object",
            description:
              "Cast a 3D ray through the mesh to measure surface hits and thickness/span.",
            properties: {
              origin: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
              direction: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
            },
            required: ["origin", "direction"],
          },
          measure: {
            type: "object",
            description:
              "Measure Euclidean distance and [dx, dy, dz] between two 3D points.",
            properties: {
              from: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
              to: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
            },
            required: ["from", "to"],
          },
        },
      },
    },
    {
      name: "read_repository",
      description:
        'Read a repository document (type "repository"): its git history and files. view "overview" gives the ' +
        'branches and head commit, "tree" lists a directory, "file" returns a file\'s text (null for binary), "log" the commits.',
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Repository document id" },
          view: { type: "string", enum: ["overview", "tree", "file", "log"] },
          path: {
            type: "string",
            description: 'File or directory path; "" is the root.',
          },
          rev: { type: "string", description: "Branch, tag or commit (default main)." },
        },
        required: ["documentId", "view"],
      },
    },
    {
      name: "commit_files",
      description:
        'Commit files to a repository document (type "repository"; create one with write_document, type "repository", content ""). ' +
        "Use it for artifacts: websites (index.html at the root is previewed live beside the chat), images, documents, decks. " +
        "Every call is one commit on the branch and is visible at once; commit after each meaningful step. " +
        "Returns {commit, parent, branch}.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Repository document id" },
          message: { type: "string", description: "Commit message" },
          files: {
            type: "array",
            description:
              "Each {path} with exactly one of: content (text), base64 (binary bytes), " +
              "upload (an upload url or key from this space, e.g. a generated image), or delete: true.",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                content: { type: "string" },
                base64: { type: "string" },
                upload: { type: "string" },
                delete: { type: "boolean" },
              },
              required: ["path"],
            },
          },
          branch: { type: "string", description: "Branch to commit to (default main)." },
          parent: {
            type: "string",
            description:
              "Commit id you built on; the commit is refused if the branch has moved since.",
          },
          replace: {
            type: "boolean",
            description: "Make files the complete tree, dropping every file not listed.",
          },
        },
        required: ["documentId", "message", "files"],
      },
    },
    {
      name: "delete_document",
      description:
        "Delete a document from the current Vektor space. By default archives the document (recoverable). Set permanent to true to delete permanently, which needs owner permission. Do not use this to remove canvas elements; use edit_canvas with a delete operation instead.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Document ID to delete" },
          permanent: {
            type: "boolean",
            description: "Permanently delete instead of archiving",
          },
        },
        required: ["documentId"],
      },
    },
    {
      name: "update_document_properties",
      description:
        "Update properties (e.g. title) on a document. Keys match ignoring case.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Document ID" },
          properties: {
            type: "object",
            description:
              'Key-value pairs. Values are stored as strings or string lists; {value, type} also sets a type, e.g. {value:"2026-10-01", type:"date"}. null deletes the property.',
          },
        },
        required: ["documentId", "properties"],
      },
    },
    ...(config.localFiles
      ? [
          {
            name: "upload_artifact",
            description:
              "Upload a file from this machine (a screenshot, image, video, PDF, …) to the current space. " +
              "Returns {url, key, name, type, size}. Put the url in your reply: markdown ![description](url) shows an image " +
              "inline, and [name](url) links any other file. Use this to send screenshots or generated files to the user, " +
              "instead of inlining their contents.",
            inputSchema: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description:
                    "Absolute path of the local file to upload, e.g. /tmp/screenshot.png.",
                },
                filename: {
                  type: "string",
                  description: "Name to store it under. Defaults to the file's own name.",
                },
                contentType: {
                  type: "string",
                  description: "MIME type. Guessed from the file name when omitted.",
                },
              },
              required: ["path"],
            },
          } satisfies McpTool,
        ]
      : []),
    {
      name: "run_workflow",
      description:
        "Run a workflow document and wait up to 50 seconds for it to settle. Returns {runId, status, error, logs, resultArtifact}; while status is still pending or running, call workflow_runs with the runId to keep waiting.",
      inputSchema: {
        type: "object",
        properties: {
          documentId: { type: "string", description: "Workflow document ID" },
          inputs: {
            type: "object",
            description: "Runtime inputs for the workflow script",
          },
          sourceExtensionId: {
            type: "string",
            description: "Extension that initiated the run",
          },
        },
        required: ["documentId"],
      },
    },
    {
      name: "workflow_runs",
      description:
        "Workflow run history, or one run once it settles. With runId it waits up to 50 seconds and returns " +
        "{runId, status, error, logs, resultArtifact}. Without, it lists a cursor-paginated page of recent runs.",
      inputSchema: {
        type: "object",
        properties: {
          runId: {
            type: "string",
            description: "Run to wait for. Omit to list recent runs.",
          },
          documentId: {
            type: "string",
            description: "Filter run history to this workflow document ID.",
          },
          sourceExtensionId: {
            type: "string",
            description: "Filter by source extension",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum runs to return (default 20, maximum 200)",
          },
          cursor: {
            type: "string",
            description: "Cursor returned by the previous page",
          },
        },
      },
    },
    {
      name: "list_series",
      description:
        "List the space's time series: name, kind, owning documentId, pointCount and retention.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "query_series",
      description:
        "Read a time series over [from, to). Without `select` it returns raw points {ts, type, fields}, newest " +
        "first with `order` and paged with `limit` and `cursor`. With `select` it aggregates into buckets of " +
        "`every` ms, optionally grouped by a field: count/sum/avg/min/max/first/last per bucket.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Series name" },
          from: { type: "integer", description: "Range start, epoch ms, inclusive" },
          to: { type: "integer", description: "Range end, epoch ms, exclusive" },
          select: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            description:
              'Aggregates, e.g. [{"fn":"count"},{"fn":"avg","column":"speed"}]. Every fn but count needs a column. Omit for raw points.',
            items: {
              type: "object",
              properties: {
                fn: {
                  type: "string",
                  enum: ["count", "sum", "avg", "min", "max", "first", "last"],
                },
                column: { type: "string" },
              },
              required: ["fn"],
            },
          },
          every: {
            type: "integer",
            description:
              "Bucket width in ms (with select). Omit for one bucket over the whole range.",
          },
          groupBy: {
            type: "string",
            description: "Field to group buckets by (with select)",
          },
          filter: {
            type: "string",
            description:
              "Terms ANDed together, e.g. `level:error -host:a speed:>=30 msg:*timeout*`.",
          },
          order: {
            type: "string",
            enum: ["asc", "desc"],
            description: "Raw points only: `desc` reads newest first (default asc).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Raw points per page (default 100)",
          },
          cursor: {
            type: "string",
            description: "Raw points only: cursor returned by the previous page",
          },
        },
        required: ["name", "from", "to"],
      },
    },
    {
      name: "list_extensions",
      description:
        "List the enabled extensions in the current space with the jobs each defines: id, name, description, inputs and outputs. " +
        'A workflow script calls a job as `await runJob("<extensionId>", "<jobId>", inputs)`; use only job ids listed here.',
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "run_extension_job",
      description:
        "Run one extension job directly and wait for its output; use list_extensions to find job ids and their declared inputs. " +
        "Long-running jobs block the turn until they finish.",
      inputSchema: {
        type: "object",
        properties: {
          extensionId: { type: "string", description: "Extension ID" },
          jobId: { type: "string", description: "Job ID" },
          inputs: {
            type: "object",
            description: "Inputs for the job (see list_extensions)",
          },
          node: {
            type: "string",
            description: "Runner or node name to run the job on",
          },
        },
        required: ["extensionId", "jobId"],
      },
    },
    {
      name: "read_chat",
      description:
        "Read the latest messages of one of the user's chats or of a bot's channel or thread, oldest first. Tool calls are left out.",
      inputSchema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "Chat ID from a chat:<id> link" },
        },
        required: ["chatId"],
      },
    },
    {
      name: "create_agent_trigger",
      description:
        "Have the agent run a prompt later, as a new chat session of the current user: " +
        'reminders ("remind me on 24 Dec to call mom") and recurring tasks. ' +
        "Give runAt for a one-time trigger or cronExpression for a recurring one. " +
        "Instead of a time, give a realtime topic and a sessionId to react to something that happens: " +
        'the event arrives as a message from "trigger (event)" with its data. Topics: ' +
        '"space:properties" (a property or label changed), "space:documents" and "document:<id>", ' +
        '"space:document-tree", "series:<name>", "space:workflow-runs" or "workflow-run:<id>", "space:chat". ' +
        "Write the prompt as an instruction to the agent that fires, with all the context it will need, " +
        "since it starts with none of this conversation.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: 'What the agent is told, e.g. "Remind the user to call mom."',
          },
          runAt: {
            type: "string",
            description:
              "ISO 8601 date-time with offset, e.g. 2026-12-24T09:00:00+01:00. Must be in the future.",
          },
          cronExpression: {
            type: "string",
            description: 'Standard 5-field cron expression, e.g. "0 9 * * 1".',
          },
          timezone: {
            type: "string",
            description: 'IANA timezone for cronExpression, e.g. "Europe/Berlin".',
          },
          sessionId: {
            type: "string",
            description:
              "A bot's channel or thread to post the prompt into, instead of a new chat session. " +
              "Required with topic; a bot defaults to its own channel.",
          },
          topic: {
            type: "string",
            description:
              'A realtime topic to watch, e.g. "space:properties" or "document:<id>".',
          },
          match: {
            type: "object",
            description:
              "Optional pattern over the watched event's data; every field must match. An object also " +
              'matches when any element of an array matches, so {"changes": {"propertyKey": "status"}} ' +
              "watches one property among several changes. Values compare exactly.",
          },
          quiet: {
            type: "boolean",
            description:
              "With a topic: note the event for the next round instead of starting one (default false).",
          },
        },
        required: ["prompt"],
      },
    },
    ...(botChannelOf(config)
      ? [
          {
            name: "propose_role_update",
            description:
              "Propose a new version of your Bot Role text, for when a person contradicts, corrects or refines what it says " +
              "(a changed opinion, a new audience, a different tone). Nothing changes yet: the proposal is shown in the " +
              "channel with what changed, and an editor applies it. Give the complete new role text, not only the change, " +
              "and keep everything that still holds.",
            inputSchema: {
              type: "object" as const,
              properties: {
                rolePrompt: {
                  type: "string",
                  description: "The complete role text as it should read once applied.",
                },
              },
              required: ["rolePrompt"],
            },
          },
          {
            name: "score_candidates",
            description:
              "Rank candidates deterministically on measurable attributes, instead of judging by feel. " +
              "Use it whenever a choice comes down to comparing options (jobs, suppliers, leads) on " +
              "attributes you can extract from their descriptions: read each candidate, fill in its " +
              "attributes, and let this tool filter and order them. Leave out any attribute the source " +
              "does not state — never guess a value; the result then lists it under `assumed` and scores " +
              "it neutral rather than bad. A hard `constraint` rejects only when the attribute is " +
              "present and breaks it; a missing one leaves the candidate ranked and appears under " +
              '`unverified`, unless the constraint sets mode "strict". Soft `criteria` form a weighted ' +
              'sum. Each criterion is either numeric (normalize maps a range to 0..1, direction "min" ' +
              "when lower is better) or categorical (values maps each label to 0..1). Booleans compare " +
              'as "true" and "false" in both values and constraints. Returns rejected ' +
              "candidates with reasons, and ranked candidates with score, per-criterion parts that add " +
              "up to it, coverage, and unverified constraints. The ranking is authoritative: explain " +
              "it from `parts`, do not reorder it.",
            inputSchema: {
              type: "object" as const,
              properties: {
                model: {
                  type: "object",
                  description:
                    "The decision model: criteria and optional hard constraints.",
                  properties: {
                    criteria: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          key: { type: "string", description: "Attribute name" },
                          weight: {
                            type: "number",
                            description: "Importance, any positive scale",
                          },
                          direction: { type: "string", enum: ["max", "min"] },
                          normalize: {
                            type: "object",
                            properties: {
                              min: { type: "number" },
                              max: { type: "number" },
                            },
                            required: ["min", "max"],
                          },
                          values: {
                            type: "object",
                            additionalProperties: { type: "number" },
                            description: "Label to score, 0..1",
                          },
                        },
                        required: ["key", "weight"],
                      },
                    },
                    constraints: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          key: { type: "string" },
                          min: { type: "number" },
                          max: { type: "number" },
                          in: { type: "array", items: { type: "string" } },
                          mode: {
                            type: "string",
                            enum: ["lenient", "strict"],
                            description:
                              'Default "lenient": a missing value does not reject. "strict" rejects unknowns too.',
                          },
                        },
                        required: ["key"],
                      },
                    },
                  },
                  required: ["criteria"],
                },
                candidates: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      attributes: {
                        type: "object",
                        additionalProperties: true,
                        description: "Attribute values extracted from the source",
                      },
                    },
                    required: ["id", "attributes"],
                  },
                },
              },
              required: ["model", "candidates"],
            },
          },
          {
            name: "direct_message",
            description:
              "Send a direct message to the person who owns you, through this space's Discord bot. " +
              "Use it to reach them outside the conversation, such as when a long task finishes or a schedule fires. " +
              "The DM starts with your bot name.",
            inputSchema: {
              type: "object" as const,
              properties: {
                message: {
                  type: "string",
                  description: "What to tell the person.",
                },
              },
              required: ["message"],
            },
          },
        ]
      : []),
    ...(managesBots(config)
      ? [
          {
            name: "list_bots",
            description:
              "List this space's bots and their channels. Use a bot's id with read_chat and send_bot_message. " +
              "Archived bots are left out unless includeArchived is true.",
            inputSchema: {
              type: "object" as const,
              properties: {
                includeArchived: {
                  type: "boolean",
                  description: "Also list archived bots, which take no new messages.",
                },
              },
            },
          },
          {
            name: "send_bot_message",
            description:
              "Send a message to another bot's channel. It starts that bot's next turn and this returns at once; " +
              "use read_chat with the bot's id to read its reply. This is for bots, not people.",
            inputSchema: {
              type: "object" as const,
              properties: {
                botId: {
                  type: "string",
                  description: "The bot's channel id, from list_bots.",
                },
                message: { type: "string", description: "What to tell the bot." },
              },
              required: ["botId", "message"],
            },
          },
          {
            name: "list_nodes",
            description:
              "List the machines and runners that can run agents for you, with the agents each offers and its " +
              "other capabilities: OS, working directory, session limit, and whether it runs jobs for the " +
              "whole space. Use a name as spawn_bot's node.",
            inputSchema: {
              type: "object" as const,
              properties: {},
            },
          },
          {
            name: "spawn_bot",
            description:
              "Spawn a bot with its own channel and environment. Give it a name and role, and optionally " +
              "a task to start now. It runs where you run unless you pass another node from list_nodes. " +
              "Archive it with archive_bot when it is done, or remove_bot to delete it.",
            inputSchema: {
              type: "object" as const,
              properties: {
                name: {
                  type: "string",
                  description: "The bot's name, shown in its channel.",
                },
                rolePrompt: {
                  type: "string",
                  description:
                    "The bot's complete role and instructions. Give it everything it needs; it starts with none of this conversation.",
                },
                task: {
                  type: "string",
                  description: "What to ask it to do now. Omit to message it later.",
                },
                node: {
                  type: "string",
                  description:
                    "Name of the machine to run it on, from list_nodes. Defaults to the machine you run on.",
                },
                nodeAgent: {
                  type: "string",
                  description: "The agent to run on that machine. Required with node.",
                },
              },
              required: ["name"],
            },
          },
          {
            name: "archive_bot",
            description:
              "Retire a bot you spawned: it keeps its channel and history, but takes no new messages and " +
              "leaves the sidebar. Restore it with restore_bot.",
            inputSchema: {
              type: "object" as const,
              properties: {
                botId: { type: "string", description: "The bot's channel id." },
              },
              required: ["botId"],
            },
          },
          {
            name: "restore_bot",
            description: "Restore a bot you archived, so it takes messages again.",
            inputSchema: {
              type: "object" as const,
              properties: {
                botId: { type: "string", description: "The bot's channel id." },
              },
              required: ["botId"],
            },
          },
          {
            name: "remove_bot",
            description:
              "Remove a bot you spawned, with its channel, threads and temporary environment.",
            inputSchema: {
              type: "object" as const,
              properties: {
                botId: { type: "string", description: "The bot's channel id." },
              },
              required: ["botId"],
            },
          },
        ]
      : []),
    {
      name: "list_agent_triggers",
      description: "List the current user's agent triggers with their time or topic.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "delete_agent_trigger",
      description: "Delete an agent trigger.",
      inputSchema: {
        type: "object",
        properties: { triggerId: { type: "string" } },
        required: ["triggerId"],
      },
    },
    ...(config.jobToken
      ? []
      : ([
          {
            name: "schedule_workflow",
            description:
              "Create a cron schedule that runs a workflow document on a recurring basis. " +
              "cronExpression is a standard 5-field expression (minute hour day month weekday), " +
              'e.g. "*/5 * * * *" for every 5 minutes — minute resolution is the finest cron ' +
              'cadence supported. For a cadence faster than a minute (e.g. "poll every 10 ' +
              'seconds"), loop with a delay inside the workflow script itself instead of trying ' +
              "to express that in cronExpression.",
            inputSchema: {
              type: "object",
              properties: {
                documentId: {
                  type: "string",
                  description: "Workflow document ID to run",
                },
                cronExpression: {
                  type: "string",
                  description: 'Standard 5-field cron expression, e.g. "0 6 * * 1"',
                },
                timezone: {
                  type: "string",
                  description:
                    'IANA timezone for evaluating the expression, e.g. "Europe/Berlin". Defaults to the server\'s local time.',
                },
                inputs: {
                  type: "object",
                  description: "Runtime inputs passed to the workflow script on each run",
                },
                enabled: {
                  type: "boolean",
                  description: "Whether the schedule is active (default true)",
                },
              },
              required: ["documentId", "cronExpression"],
            },
          },
          {
            name: "list_workflow_schedules",
            description:
              "List cron schedules for workflow documents in the current space.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "delete_workflow_schedule",
            description: "Delete a workflow cron schedule. Run history is preserved.",
            inputSchema: {
              type: "object",
              properties: {
                scheduleId: { type: "string", description: "Schedule ID to delete" },
              },
              required: ["scheduleId"],
            },
          },
        ] satisfies McpTool[])),
    ...(() => {
      const providers = config.connectedProviders ?? [];
      if (providers.length === 0) return [];
      return [
        {
          name: "integration_api_request",
          description:
            "Call a connected integration's API using the current user's OAuth token. " +
            "Returns {ok, status, statusText, headers, body}; upstream errors are not raised, so check ok and status.",
          inputSchema: {
            type: "object",
            properties: {
              provider: { type: "string", enum: providers },
              method: {
                type: "string",
                enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
                description: "Default GET.",
              },
              path: {
                type: "string",
                description:
                  "Path relative to the provider's API base path, with any query string.",
              },
              headers: {
                type: "object",
                description: "Only Accept and Content-Type are forwarded.",
              },
              body: {
                type: "string",
                description: "Request body; ignored for GET and DELETE.",
              },
            },
            required: ["provider", "path"],
          },
        } satisfies McpTool,
      ];
    })(),
    ...(config.documentId
      ? [
          {
            name: "get_current_document",
            description: "Get current document from AI chat context.",
            inputSchema: {
              type: "object",
              properties: {},
            },
          } satisfies McpTool,
        ]
      : []),
  ];
}

function spaceConfig(config: VektorMcpConfig, spaceId: unknown): VektorMcpConfig {
  const space = config.spaces?.find((candidate) => candidate.id === spaceId);
  if (!space) {
    throw new Error(
      `Unknown space "${String(spaceId)}". Available: ${(config.spaces ?? []).map((s) => s.id).join(", ") || config.spaceId}`,
    );
  }
  return {
    ...config,
    spaceId: space.id,
    jobToken: space.jobToken,
    documentId: undefined,
  };
}

export async function uploadFile(
  config: VektorApiConfig,
  options: {
    filename: string;
    contentBase64: string;
    contentType?: string;
    documentId?: string;
  },
) {
  const bytes = Buffer.from(options.contentBase64, "base64");
  const query = new URLSearchParams({ filename: options.filename });
  if (options.documentId) {
    query.set("documentId", options.documentId);
  }
  return await apiRequest(config, `/api/v1/spaces/${config.spaceId}/uploads?${query}`, {
    method: "POST",
    body: bytes,
    headers: {
      Origin: new URL(config.apiUrl).origin,
      "Content-Type": options.contentType ?? "application/octet-stream",
    },
  });
}

async function readUpload(config: VektorMcpConfig, upload: string): Promise<Buffer> {
  const path = upload.includes("/uploads/")
    ? new URL(upload, config.apiUrl).pathname
    : `/api/v1/spaces/${config.spaceId}/uploads/${upload}`;
  const response = await apiResponse(config, path, { headers: { Accept: "*/*" } });
  return Buffer.from(await response.arrayBuffer());
}

export async function commitFiles(
  config: VektorMcpConfig,
  args: Record<string, unknown>,
) {
  const documentId = expectString(args, "documentId");
  if (!Array.isArray(args.files)) throw new Error("files must be an array");
  const files = await Promise.all(
    args.files.map(async (entry) => {
      const file = assertObject(entry, "file");
      const path = expectString(file, "path");
      if (file.delete === true) return { path, delete: true };
      if (typeof file.content === "string") return { path, content: file.content };
      if (typeof file.base64 === "string") return { path, base64: file.base64 };
      if (typeof file.upload === "string") {
        return {
          path,
          base64: (await readUpload(config, file.upload)).toString("base64"),
        };
      }
      throw new Error(`${path} needs content, base64, upload or delete`);
    }),
  );
  return await apiRequest(
    config,
    `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/git`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: new URL(config.apiUrl).origin,
      },
      body: JSON.stringify({
        message: expectString(args, "message"),
        branch: expectString(args, "branch", { optional: true }),
        parent: expectString(args, "parent", { optional: true }),
        replace: args.replace === true,
        files,
      }),
    },
  );
}

export async function installExtension(
  config: VektorMcpConfig,
  options: { filename: string; contentBase64: string },
) {
  const form = new FormData();
  const bytes = Buffer.from(options.contentBase64, "base64");
  form.set("file", new Blob([bytes], { type: "application/zip" }), options.filename);
  return await apiRequest(config, `/api/v1/spaces/${config.spaceId}/extensions`, {
    method: "POST",
    body: form,
    headers: { Origin: new URL(config.apiUrl).origin },
  });
}

function summarizeDocument(
  doc: Record<string, unknown>,
  request: { parentId?: string; hasQuery: boolean; properties?: string[] },
) {
  const wanted = new Set(
    ["title", ...(request.properties ?? [])].map((key) => key.toLowerCase()),
  );
  return {
    id: doc.id,
    type: doc.type ?? "document",
    parentId: request.parentId ? undefined : (doc.parentId ?? undefined),
    updatedAt: doc.updatedAt,
    properties: Object.fromEntries(
      Object.entries(doc.properties as Record<string, unknown>).filter(([key]) =>
        wanted.has(key.toLowerCase()),
      ),
    ),
    snippet: request.hasQuery ? doc.snippet || undefined : undefined,
    fileUrl: doc.fileUrl,
  };
}

function isHiddenProperty(key: string): boolean {
  return key.startsWith("_");
}

function hideInternalProperties(response: unknown, requested: string[] = []): unknown {
  if (!response || typeof response !== "object") return response;
  const keep = new Set(requested.map((key) => key.toLowerCase()));
  return Object.fromEntries(
    Object.entries(response).map(([key, value]) => {
      const properties = (value as { properties?: unknown } | null)?.properties;
      if (!properties || typeof properties !== "object") return [key, value];
      return [
        key,
        {
          ...value,
          properties: Object.fromEntries(
            Object.entries(properties).filter(
              ([name]) => !isHiddenProperty(name) || keep.has(name.toLowerCase()),
            ),
          ),
        },
      ];
    }),
  );
}

async function databaseColumns(
  config: VektorMcpConfig,
  database: { id: string; properties: Record<string, unknown> },
): Promise<Array<{ name: string; type: string | null }>> {
  const schema = database.properties._schema;
  if (typeof schema === "string" && schema) {
    const declared = JSON.parse(schema) as {
      columns: Array<{ name: string; type: string }>;
    };
    return declared.columns.map(({ name, type }) => ({ name, type }));
  }

  const { properties } = (await apiRequest(
    config,
    `/api/v1/spaces/${config.spaceId}/properties${buildQuery({ parentId: database.id })}`,
  )) as { properties: Array<{ name: string; type: string | null }> };
  return properties.filter(
    ({ name }) => !isHiddenProperty(name) && name.toLowerCase() !== "title",
  );
}

function expectStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new Error(`${key} must be an array of non-empty strings`);
  }
  return value;
}

async function awaitWorkflowRun(config: VektorMcpConfig, runId: string) {
  const run = (await apiRequest(
    config,
    `/api/v1/spaces/${config.spaceId}/workflows/runs/${encodeURIComponent(runId)}?wait=50`,
  )) as {
    runId: string;
    createdAt: string;
    status: string;
    error: string | null;
    resultArtifact: unknown;
  };
  const logs = await readWorkflowRunLogLines(
    (path) => apiRequest(config, path),
    config.spaceId,
    run,
  );
  return {
    runId,
    status: run.status,
    error: run.error,
    logs,
    resultArtifact: run.resultArtifact,
  };
}

export function translateCanvasOperation(
  operation: unknown,
  aliases: Record<string, string> | undefined,
): unknown {
  const translated = translateCanvasIds([operation], aliases);
  return Array.isArray(translated) ? translated[0] : operation;
}

function translateCanvasIds(
  operations: unknown,
  aliases: Record<string, string> | undefined,
): unknown {
  if (!aliases || !Array.isArray(operations)) return operations;
  const selection = [...new Set(Object.values(aliases))];
  const translate = (value: unknown): unknown =>
    typeof value === "string" ? (aliases[value] ?? value) : value;
  const targets = new Set([
    "patch",
    "update",
    "delete",
    "align",
    "distribute",
    "front",
    "back",
  ]);
  return operations.map((operation) => {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
      return operation;
    }
    const next = { ...(operation as Record<string, unknown>) };
    const targetsSelection = targets.has(String(next.op));
    // A comment edits the elements it is attached to by default when id/ids are
    // omitted, while still allowing per-element targeting via alias or real id.
    if (targetsSelection) {
      const hasId = typeof next.id === "string" && next.id.length > 0;
      const hasIds = Array.isArray(next.ids) && next.ids.length > 0;
      if (hasId) {
        next.id = translate(next.id);
      }
      if (hasIds) {
        next.ids = (next.ids as unknown[]).map(translate);
      }
      if (!hasId && !hasIds && selection.length > 0) {
        next.ids = selection;
        delete next.id;
      }
    }
    for (const key of ["from", "to"]) {
      const value = next[key];
      if (typeof value === "string") {
        next[key] = translate(value);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        const endpoint = { ...(value as Record<string, unknown>) };
        if (typeof endpoint.id === "string") endpoint.id = translate(endpoint.id);
        next[key] = endpoint;
      }
    }
    if (typeof next.in === "string") {
      const parent = translate(next.in);
      if (!targetsSelection) next.in = parent;
      else if (typeof parent === "string" && selection.includes(parent)) next.in = parent;
      else delete next.in;
    }
    return next;
  });
}

export type CanvasEditSummary = {
  applied: number;
  failed: number;
  created: string[];
  changed: string[];
  warnings: string[];
  errors: Array<{ line: number; error: string }>;
  frames: Record<string, { x: number; y: number; w: number; h: number }>;
  placed?: Record<string, { x: number; y: number; w: number; h: number }>;
  bounds?: { x: number; y: number; w: number; h: number };
};

async function renderCanvasPng(
  config: VektorMcpConfig,
  documentId: string,
  query: Record<string, string | number | undefined>,
) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const suffix = search.toString() ? `?${search.toString()}` : "";
  const response = await apiResponse(
    config,
    `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/canvas/render${suffix}`,
    { headers: { Accept: "image/png" } },
  );
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    region: response.headers.get("X-Canvas-Region"),
    scale: response.headers.get("X-Canvas-Scale"),
  };
}

function aliasCanvasSummary(
  summary: CanvasEditSummary,
  aliases: Record<string, string> | undefined,
): CanvasEditSummary {
  if (!aliases) return summary;
  const reverse = new Map<string, string>();
  for (const [alias, id] of Object.entries(aliases)) reverse.set(id, alias);
  if (reverse.size === 0) return summary;
  const mapId = (id: string) => reverse.get(id) ?? id;
  const mapText = (text: string) => {
    let out = text;
    for (const [id, alias] of reverse) {
      if (out.includes(id)) out = out.replaceAll(id, alias);
    }
    return out;
  };
  return {
    ...summary,
    created: summary.created.map(mapId),
    changed: summary.changed.map(mapId),
    warnings: summary.warnings.map(mapText),
    errors: summary.errors.map((entry) => ({
      ...entry,
      error: mapText(entry.error),
    })),
  };
}

export async function presentCanvasEdit(
  config: VektorMcpConfig,
  documentId: string,
  rawSummary: CanvasEditSummary,
  check = true,
): Promise<unknown> {
  const summary = aliasCanvasSummary(rawSummary, config.idAliases);
  const ok = summary.failed === 0;
  if (!check || summary.changed.length === 0) {
    return { ok, ...summary };
  }
  const parts = [
    `Canvas updated: ${summary.applied} operation${summary.applied === 1 ? "" : "s"} applied`,
  ];
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.warnings.length > 0)
    parts.push(
      `${summary.warnings.length} layout warning(s): ${summary.warnings.slice(0, 3).join("; ")}`,
    );
  if (summary.errors.length > 0)
    parts.push(
      `errors: ${summary.errors
        .slice(0, 3)
        .map((entry) => `line ${entry.line}: ${entry.error}`)
        .join("; ")}`,
    );
  if (!ok) parts.push("Fix the errors and warnings, then check again.");
  else parts.push("Preview of the changed area follows.");
  try {
    let query: Record<string, string | number | undefined> = {};
    const frameIds = Object.keys(summary.frames);
    if (frameIds.length === 1) {
      query = { frame: frameIds[0] };
    } else if (summary.bounds && summary.bounds.w > 0 && summary.bounds.h > 0) {
      const pad = 60;
      query = {
        x: Math.floor(summary.bounds.x - pad),
        y: Math.floor(summary.bounds.y - pad),
        w: Math.ceil(summary.bounds.w + pad * 2),
        h: Math.ceil(summary.bounds.h + pad * 2),
      };
    }
    const rendered = await renderCanvasPng(config, documentId, query);
    const upload = (await uploadFile(config, {
      filename: `canvas-preview-${Date.now()}.png`,
      contentBase64: rendered.bytes.toString("base64"),
      contentType: "image/png",
    })) as { key: string };
    return {
      kind: "image",
      mediaType: "image/png",
      data: rendered.bytes.toString("base64"),
      key: upload.key,
      description: parts.join(". "),
      meta: { ok, ...summary },
    } satisfies ToolImage;
  } catch (error) {
    return {
      ok,
      ...summary,
      previewError: error instanceof Error ? error.message : String(error),
    };
  }
}

type CanvasRect = { x: number; y: number; w: number; h: number };

function unionCanvasRect(a: CanvasRect | null, b: CanvasRect): CanvasRect {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

export function summarizeCanvasLineResults(
  lineResults: (CanvasLineResponse | undefined)[],
  sent: number,
  options: { streamError?: unknown; rejections?: unknown[] } = {},
): CanvasEditSummary {
  const created: string[] = [];
  const changed: string[] = [];
  const warnings: string[] = [];
  const errors: Array<{ line: number; error: string }> = [];
  const frames: Record<string, CanvasRect> = {};
  const placed: Record<string, CanvasRect> = {};
  let bounds: CanvasRect | null = null;
  let applied = 0;

  for (let index = 0; index < sent; index++) {
    const response = lineResults[index];
    if (!response) {
      const reason = options.rejections?.[index];
      errors.push({
        line: index + 1,
        error:
          reason === undefined
            ? "No result returned for this operation"
            : reason instanceof Error
              ? reason.message
              : String(reason),
      });
      continue;
    }
    if (!response.ok) {
      errors.push({ line: index + 1, error: response.error });
      continue;
    }
    applied++;
    const value = response as Record<string, unknown>;
    if (Array.isArray(value.created))
      for (const id of value.created) created.push(String(id));
    if (Array.isArray(value.changed))
      for (const id of value.changed) changed.push(String(id));
    if (Array.isArray(value.warnings))
      for (const warning of value.warnings) warnings.push(String(warning));
    if (value.frames && typeof value.frames === "object") {
      for (const [id, rect] of Object.entries(
        value.frames as Record<string, CanvasRect>,
      )) {
        frames[id] = rect;
      }
    }
    if (value.placed && typeof value.placed === "object") {
      for (const [id, rect] of Object.entries(
        value.placed as Record<string, CanvasRect>,
      )) {
        placed[id] = rect;
      }
    }
    if (value.bounds && typeof value.bounds === "object") {
      bounds = unionCanvasRect(bounds, value.bounds as CanvasRect);
    }
  }
  if (options.streamError && errors.length === 0) {
    errors.push({
      line: sent + 1,
      error:
        options.streamError instanceof Error
          ? options.streamError.message
          : String(options.streamError),
    });
  }
  return {
    applied,
    failed: errors.length,
    created,
    changed,
    warnings,
    errors,
    frames,
    ...(Object.keys(placed).length > 0 ? { placed } : {}),
    ...(bounds ? { bounds } : {}),
  };
}

export async function executeCanvasLineEdit(
  config: VektorMcpConfig,
  documentId: string,
  operations: unknown,
  check = true,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("operations must be a non-empty list.");
  }
  const stream = new CanvasLineStream(config, documentId, signal);
  const pending = operations.map((operation) =>
    stream.apply(translateCanvasOperation(operation, config.idAliases)),
  );
  let lineResults: (CanvasLineResponse | undefined)[] = stream.results();
  let streamError: unknown = null;
  try {
    lineResults = await stream.finish();
  } catch (error) {
    streamError = error;
    lineResults = stream.results();
  }
  const settled = await Promise.allSettled(pending);
  const rejections = settled.map((outcome) =>
    outcome.status === "rejected" ? outcome.reason : undefined,
  );
  const summary = summarizeCanvasLineResults(lineResults, operations.length, {
    streamError,
    rejections,
  });
  return await presentCanvasEdit(config, documentId, summary, check);
}

export async function callTool(
  baseConfig: VektorMcpConfig,
  name: string,
  rawArgs: unknown,
  workspace?: ToolWorkspace,
) {
  const { space: spaceId, ...args } = assertObject(rawArgs ?? {}, "tool arguments");
  const config = spaceId === undefined ? baseConfig : spaceConfig(baseConfig, spaceId);
  if (config.allowedTools && !config.allowedTools.includes(name)) {
    throw new Error(`The ${name} tool is not available in this context`);
  }

  switch (name) {
    case "search_documents": {
      const q = expectString(args, "q", { optional: true });
      const parentId = expectString(args, "parentId", { optional: true });
      const properties = expectStringArray(args, "properties");
      const response = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/search${buildQuery({
          q,
          limit: expectNumber(args, "limit", { optional: true }),
          cursor: expectString(args, "cursor", { optional: true }),
          parentId,
          filters: args.filters === undefined ? undefined : JSON.stringify(args.filters),
        })}`,
      )) as { results: Array<Record<string, unknown>>; nextCursor: string | null };
      return {
        results: response.results.map((doc) =>
          summarizeDocument(doc, { parentId, hasQuery: q !== undefined, properties }),
        ),
        nextCursor: response.nextCursor,
      };
    }
    case "read_document": {
      const documentId = expectString(args, "documentId");
      const rev = expectNumber(args, "rev", { optional: true });
      const response = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}${buildQuery(
          rev !== undefined ? { rev } : { live: "true" },
        )}`,
      )) as {
        document?: { id: string; type?: string; properties: Record<string, unknown> };
      };
      const visible = hideInternalProperties(
        response,
        expectStringArray(args, "properties"),
      );
      return response.document?.type === "database"
        ? {
            ...(visible as object),
            columns: await databaseColumns(config, response.document),
          }
        : visible;
    }
    case "read_file": {
      const raw = expectString(args, "path");
      const path =
        uploadKeyFromUrl(config.spaceId, raw) ?? (isSafeUploadPath(raw) ? raw : null);
      if (!path) {
        throw new Error(
          `Invalid upload path "${raw}" — pass the id of a search_documents file result`,
        );
      }
      const extension = path.split(".").pop()?.toLowerCase() ?? "";
      const response = await apiResponse(
        config,
        `/api/v1/spaces/${config.spaceId}/uploads/${path}`,
        { headers: { Accept: "*/*" } },
      );
      const bytes = Buffer.from(await response.arrayBuffer());

      const mediaType = VIEWABLE_IMAGE_MEDIA_TYPES[extension];
      if (mediaType) {
        if (bytes.length > MAX_READ_IMAGE_BYTES) {
          throw new Error(
            `"${path}" is too large to view (${bytes.length} bytes, limit ${MAX_READ_IMAGE_BYTES})`,
          );
        }
        return {
          kind: "image",
          mediaType,
          data: bytes.toString("base64"),
          key: path,
          description: `Image ${path}.`,
        } satisfies ToolImage;
      }

      if (bytes.length > MAX_READ_FILE_BYTES) {
        return {
          path,
          mimeType: mimeTypeForExtension(extension),
          size: bytes.length,
          note: "File exceeds 25 MB and was not saved to the workspace.",
        };
      }

      if (extension === "pdf") {
        const inspection = await config.pdf.inspect(bytes);
        if (!inspection) {
          throw new Error(
            "PDF reading is unavailable — the native pdf addon is not built",
          );
        }
        if (!workspace) {
          return {
            path,
            mimeType: mimeTypeForExtension(extension),
            size: bytes.length,
            pageCount: inspection.pageCount,
            needsOcr: inspection.needsOcr,
            ...(inspection.markdown ? { text: inspection.markdown } : {}),
          };
        }
        const savedTo = await workspace.writeFile(`uploads/${path}`, bytes);
        const textSavedTo = inspection.markdown
          ? await workspace.writeFile(
              `uploads/${path}.md`,
              Buffer.from(inspection.markdown),
            )
          : undefined;
        const page = expectNumber(args, "page", { optional: true }) ?? 1;
        const rendered = await config.pdf.renderPage(bytes, page, 1600);
        if (!rendered) {
          throw new Error(
            "PDF reading is unavailable — the native pdf addon is not built",
          );
        }
        // Persist the render as its own upload: chat history re-hydrates
        // images from their attachment key, which must point at image bytes.
        const upload = (await uploadFile(config, {
          filename: `${basename(path)}-page-${page}.png`,
          contentBase64: rendered.png.toString("base64"),
          contentType: "image/png",
        })) as { key: string };
        const textNote = inspection.needsOcr
          ? " Scanned document — the pages carry no text layer, read the images."
          : textSavedTo
            ? ` The extracted text layer is at ${textSavedTo}.`
            : "";
        return {
          kind: "image",
          mediaType: "image/png",
          data: rendered.png.toString("base64"),
          key: upload.key,
          description: `Page ${page} of ${inspection.pageCount} of ${path}.${textNote}`,
          meta: {
            path,
            savedTo,
            mimeType: mimeTypeForExtension(extension),
            size: bytes.length,
            pageCount: inspection.pageCount,
            needsOcr: inspection.needsOcr,
            ...(textSavedTo ? { textSavedTo } : {}),
          },
        } satisfies ToolImage;
      }

      if (!workspace) {
        return {
          path,
          mimeType: mimeTypeForExtension(extension),
          size: bytes.length,
          base64: bytes.toString("base64"),
        };
      }

      const savedTo = await workspace.writeFile(`uploads/${path}`, bytes);
      const text = new TextDecoder().decode(bytes);
      const preview =
        !text.includes("\0") && text.trim()
          ? text.slice(0, READ_FILE_PREVIEW_CHARS)
          : undefined;
      return {
        path,
        savedTo,
        mimeType: mimeTypeForExtension(extension),
        size: bytes.length,
        ...(preview !== undefined ? { preview } : {}),
      };
    }
    case "read_canvas":
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(expectString(args, "documentId"))}/canvas`,
      );
    case "edit_canvas": {
      const documentId = expectString(args, "documentId");
      if (
        config.idAliases &&
        Array.isArray(args.operations) &&
        args.operations.length === 0
      ) {
        return {
          applied: 0,
          failed: 0,
          created: [],
          changed: [],
          warnings: ["The comment produced no canvas operation."],
          errors: [],
          frames: {},
        };
      }
      return await executeCanvasLineEdit(
        config,
        documentId,
        args.operations,
        args.check !== false,
      );
    }
    case "view_canvas": {
      const documentId = expectString(args, "documentId");
      const rawElement = expectString(args, "element", { optional: true });
      const element =
        rawElement && config.idAliases?.[rawElement]
          ? config.idAliases[rawElement]
          : rawElement;
      const rawElements = Array.isArray(args.elements)
        ? args.elements.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
      const elements =
        rawElements.length > 0
          ? rawElements.map((id) => config.idAliases?.[id] ?? id).join(",")
          : undefined;
      const rawFrame = expectString(args, "frame", { optional: true });
      const frame =
        rawFrame && config.idAliases?.[rawFrame] ? config.idAliases[rawFrame] : rawFrame;
      const showIds = args.ids === true || rawElements.length > 0;
      const query = {
        element,
        elements,
        frame,
        x: expectNumber(args, "x", { optional: true }),
        y: expectNumber(args, "y", { optional: true }),
        w: expectNumber(args, "w", { optional: true }),
        h: expectNumber(args, "h", { optional: true }),
        ids: showIds ? "true" : undefined,
        aliases:
          showIds && config.idAliases ? JSON.stringify(config.idAliases) : undefined,
      };
      const rendered = await renderCanvasPng(config, documentId, query);
      const upload = (await uploadFile(config, {
        filename: `canvas-view-${Date.now()}.png`,
        contentBase64: rendered.bytes.toString("base64"),
        contentType: "image/png",
      })) as { key: string };
      return {
        kind: "image",
        mediaType: "image/png",
        data: rendered.bytes.toString("base64"),
        key: upload.key,
        description:
          rawElements.length > 0
            ? `Rendered elements ${rawElements.join(", ")} side-by-side (labeled with ids).`
            : rawElement
              ? `Rendered element ${rawElement} (world region x,y,w,h = ${rendered.region} at scale ${rendered.scale}).`
              : `Rendered world region x,y,w,h = ${rendered.region} at scale ${rendered.scale}.`,
      } satisfies ToolImage;
    }
    case "inspect_model": {
      let src = expectString(args, "src", { optional: true });
      if (!src) {
        const documentId = expectString(args, "documentId", { optional: true });
        const rawElementId = expectString(args, "elementId", { optional: true });
        if (!documentId || !rawElementId) {
          throw new Error("Provide either src or both documentId and elementId");
        }
        const elementId = config.idAliases?.[rawElementId] ?? rawElementId;
        const canvas = (await apiRequest(
          config,
          `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/canvas`,
        )) as { elements?: Array<Record<string, unknown>> };
        const match = canvas.elements?.find((el) => el.id === elementId);
        if (!match || typeof match.src !== "string") {
          throw new Error(`Model element ${rawElementId} not found on canvas`);
        }
        src = match.src;
      }

      let modelBytes: Uint8Array;
      const uploadKey = uploadKeyFromUrl(config.spaceId, src);
      if (uploadKey) {
        const res = await apiResponse(
          config,
          `/api/v1/spaces/${config.spaceId}/uploads/${uploadKey}`,
        );
        modelBytes = new Uint8Array(await res.arrayBuffer());
      } else if (/^https?:\/\//i.test(src)) {
        const res = await config.fetch(src, {
          method: "GET",
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`Failed to fetch model (${res.status})`);
        modelBytes = new Uint8Array(await res.arrayBuffer());
      } else {
        throw new Error("Unsupported model URL");
      }

      const toVec3 = (v: unknown): [number, number, number] => {
        if (
          !Array.isArray(v) ||
          v.length !== 3 ||
          !v.every((n) => typeof n === "number" && Number.isFinite(n))
        ) {
          throw new Error("Expected a [x, y, z] 3D vector of numbers");
        }
        return [v[0], v[1], v[2]];
      };

      const rawSlice = args.slice as Record<string, unknown> | undefined;
      const slice =
        rawSlice && typeof rawSlice === "object"
          ? {
              axis: expectString(rawSlice, "axis") as "x" | "y" | "z",
              at: expectNumber(rawSlice, "at") ?? 0,
            }
          : undefined;
      const rawRay = args.ray as Record<string, unknown> | undefined;
      const ray =
        rawRay && typeof rawRay === "object"
          ? { origin: toVec3(rawRay.origin), direction: toVec3(rawRay.direction) }
          : undefined;
      const rawMeasure = args.measure as Record<string, unknown> | undefined;
      const measure =
        rawMeasure && typeof rawMeasure === "object"
          ? { from: toVec3(rawMeasure.from), to: toVec3(rawMeasure.to) }
          : undefined;

      const inspection = await inspectModel(modelBytes, { slice, ray, measure });
      const view = (expectString(args, "view", { optional: true }) ?? "sheet") as
        | "sheet"
        | "none"
        | ModelViewPreset;
      if (view === "none") return inspection;

      const png =
        view === "sheet"
          ? await renderModelSheetPng(modelBytes, { format: inspection.format })
          : await renderModelPng(modelBytes, {
              format: inspection.format,
              view,
              projection: expectString(args, "projection", { optional: true }) as
                | "perspective"
                | "orthographic"
                | undefined,
              yaw: expectNumber(args, "yaw", { optional: true }),
              pitch: expectNumber(args, "pitch", { optional: true }),
              width: 512,
              height: 512,
            });

      const upload = (await uploadFile(config, {
        filename: `model-inspect-${Date.now()}.png`,
        contentBase64: Buffer.from(png).toString("base64"),
        contentType: "image/png",
      })) as { key: string };

      return {
        kind: "image",
        mediaType: "image/png",
        data: Buffer.from(png).toString("base64"),
        key: upload.key,
        description: JSON.stringify(inspection),
      } satisfies ToolImage;
    }
    case "get_current_document":
      if (!config.documentId) {
        throw new Error("Current document not available");
      }
      return hideInternalProperties(
        await apiRequest(
          config,
          `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(config.documentId)}?live=true`,
        ),
      );
    case "write_document": {
      const documentId = expectString(args, "documentId", { optional: true });
      const content = expectString(args, "content");
      if (documentId) {
        return hideInternalProperties(
          await apiRequest(
            config,
            `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}`,
            {
              method: "PUT",
              headers: {
                "Content-Type": "application/json",
                Origin: new URL(config.apiUrl).origin,
              },
              body: JSON.stringify({
                content,
              }),
            },
          ),
        );
      }
      const title = expectString(args, "title", { optional: true });
      const type = expectString(args, "type", { optional: true });
      const parentId = expectString(args, "parentId", { optional: true });
      const body: Record<string, unknown> = { content };
      if (title) body.properties = { title };
      if (type) {
        body.type = type;
      }
      if (parentId) body.parentId = parentId;
      return hideInternalProperties(
        await apiRequest(config, `/api/v1/spaces/${config.spaceId}/documents`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify(body),
        }),
      );
    }
    case "edit_document": {
      const documentId = expectString(args, "documentId");
      const operations = args.operations;
      if (!Array.isArray(operations) || operations.length === 0) {
        throw new Error("operations must be a non-empty array");
      }
      return hideInternalProperties(
        await apiRequest(
          config,
          `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/edit`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: new URL(config.apiUrl).origin,
            },
            body: JSON.stringify({ operations }),
          },
        ),
      );
    }
    case "read_repository": {
      const documentId = expectString(args, "documentId");
      const view = expectString(args, "view");
      const views: Record<string, string> = {
        overview: "overview",
        tree: "tree",
        file: "blob",
        log: "log",
      };
      if (!views[view]) throw new Error(`Unknown view "${view}"`);
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}/git${buildQuery(
          {
            view: views[view],
            path: typeof args.path === "string" ? args.path : undefined,
            rev: expectString(args, "rev", { optional: true }),
          },
        )}`,
      );
    }
    case "commit_files":
      return await commitFiles(config, args);
    case "delete_document": {
      const documentId = expectString(args, "documentId");
      const permanent = args.permanent === true;
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}${permanent ? "?permanent=true" : ""}`,
        {
          method: "DELETE",
          headers: { Origin: new URL(config.apiUrl).origin },
        },
      );
    }
    case "update_document_properties": {
      const documentId = expectString(args, "documentId");
      const properties = expectObject(args, "properties");
      return hideInternalProperties(
        await apiRequest(
          config,
          `/api/v1/spaces/${config.spaceId}/documents/${encodeURIComponent(documentId)}`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Origin: new URL(config.apiUrl).origin,
            },
            body: JSON.stringify({ properties }),
          },
        ),
        Object.keys(properties),
      );
    }
    case "upload_artifact": {
      if (!config.localFiles)
        throw new Error(
          "upload_artifact is only available to an agent on its own machine.",
        );
      const path = expectString(args, "path");
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new Error(`No file at ${path}`);
      if (info.size > MAX_ARTIFACT_BYTES)
        throw new Error(
          `File is ${Math.ceil(info.size / 1024 / 1024)} MB; uploads are limited to ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB.`,
        );
      const filename =
        expectString(args, "filename", { optional: true }) ?? basename(path);
      const file = Bun.file(path);
      const contentType =
        expectString(args, "contentType", { optional: true }) ||
        file.type ||
        "application/octet-stream";
      const uploaded = (await uploadFile(config, {
        filename,
        contentBase64: Buffer.from(await file.arrayBuffer()).toString("base64"),
        contentType,
      })) as { key: string; url: string };
      return { ...uploaded, name: filename, type: contentType, size: info.size };
    }
    case "run_workflow": {
      const documentId = expectString(args, "documentId");
      const inputs = expectObject(args, "inputs", { optional: true });
      const sourceExtensionId = expectString(args, "sourceExtensionId", {
        optional: true,
      });
      const body: Record<string, unknown> = { documentId };
      if (inputs) body.inputs = inputs;
      if (sourceExtensionId) body.sourceExtensionId = sourceExtensionId;
      const { runId } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/workflows/runs`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify(body),
        },
      )) as { runId: string };
      return await awaitWorkflowRun(config, runId);
    }
    case "workflow_runs": {
      const runId = expectString(args, "runId", { optional: true });
      if (runId !== undefined) return await awaitWorkflowRun(config, runId);
      const documentId = expectString(args, "documentId", { optional: true });
      const sourceExtensionId = expectString(args, "sourceExtensionId", {
        optional: true,
      });
      const limit = expectNumber(args, "limit", { optional: true });
      const cursor = expectString(args, "cursor", { optional: true });
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/workflows/runs${buildQuery({
          filterDocumentId: documentId,
          sourceExtensionId,
          limit,
          cursor,
        })}`,
      );
    }
    case "list_series":
      return await apiRequest(config, `/api/v1/spaces/${config.spaceId}/series`);
    case "query_series": {
      const seriesName = expectString(args, "name");
      if (args.select === undefined) {
        return await apiRequest(
          config,
          `/api/v1/spaces/${config.spaceId}/series/${encodeURIComponent(seriesName)}/points${buildQuery(
            {
              from: expectNumber(args, "from"),
              to: expectNumber(args, "to"),
              filter: expectString(args, "filter", { optional: true }),
              order: expectString(args, "order", { optional: true }),
              limit: expectNumber(args, "limit", { optional: true }) ?? 100,
              cursor: expectString(args, "cursor", { optional: true }),
            },
          )}`,
        );
      }
      const groupBy = expectString(args, "groupBy", { optional: true });
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/series/${encodeURIComponent(seriesName)}/query`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify({
            from: expectNumber(args, "from"),
            to: expectNumber(args, "to"),
            every: expectNumber(args, "every", { optional: true }),
            groupBy: groupBy ? { column: groupBy } : undefined,
            select: args.select,
            filter: expectString(args, "filter", { optional: true }),
          }),
        },
      );
    }
    case "score_candidates": {
      const model = readDecisionModel(args.model);
      const candidates = readDecisionCandidates(args.candidates);
      return scoreCandidates(model, candidates);
    }
    case "propose_role_update": {
      const channelId = botChannelOf(config);
      if (!channelId) throw new Error("Only a bot has a role to propose changes to.");
      const rolePrompt = expectString(args, "rolePrompt").trim();
      if (!rolePrompt) throw new Error("rolePrompt must not be empty");
      const { session } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(channelId)}`,
      )) as { session: ChatSessionSummary };
      return {
        proposed: true,
        previous: session.rolePrompt,
        note: "Shown in the channel with what changed; your role text changes once an editor applies it. Meanwhile do what was asked in this conversation, and do not dwell on the proposal.",
      };
    }
    case "list_nodes": {
      const { targets } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/available-runners?for=agents`,
      )) as { targets: RunnerTarget[] };
      return { targets };
    }
    case "list_bots": {
      const { sessions } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions`,
      )) as { sessions: ChatSessionSummary[] };
      const includeArchived = args.includeArchived === true;
      return {
        bots: sessions
          .filter((session) => includeArchived || !session.archived)
          .map(({ id, title, access, managedBy, archived }) => ({
            id,
            title,
            access,
            managedBy,
            archived,
          })),
      };
    }
    case "send_bot_message": {
      const botId = expectString(args, "botId");
      const message = expectString(args, "message");
      await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(botId)}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: message }),
        },
      );
      return {
        botId,
        note: "Delivered; that bot answers it in its next turn, after any it is busy with. Use read_chat to read the reply.",
      };
    }
    case "direct_message": {
      const channelId = botChannelOf(config);
      if (!channelId) throw new Error("Only a bot can send a direct message.");
      const message = expectString(args, "message");
      await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(channelId)}/direct-message`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: message }),
        },
      );
      return {
        sent: true,
        note: "Delivered to the person who owns you as a Discord direct message.",
      };
    }
    case "spawn_bot": {
      const name = expectString(args, "name");
      const rolePrompt = expectString(args, "rolePrompt", { optional: true });
      const task = expectString(args, "task", { optional: true });
      const node = expectString(args, "node", { optional: true });
      const nodeAgent = expectString(args, "nodeAgent", { optional: true });
      const { bot } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, rolePrompt, task, node, nodeAgent }),
        },
      )) as { bot: ChatSessionSummary };
      return {
        botId: bot.id,
        name: bot.title,
        node: bot.node,
        nodeAgent: bot.nodeAgent,
        note: "Started; give it a task with send_bot_message or wait for the one it has, then archive_bot when done.",
      };
    }
    case "archive_bot": {
      const botId = expectString(args, "botId");
      await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(botId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true }),
        },
      );
      return {
        botId,
        archived: true,
        note: "Its channel and history are kept; restore_bot brings it back.",
      };
    }
    case "restore_bot": {
      const botId = expectString(args, "botId");
      await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(botId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: false }),
        },
      );
      return { botId, archived: false };
    }
    case "remove_bot": {
      const botId = expectString(args, "botId");
      await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(botId)}`,
        { method: "DELETE" },
      );
      return { botId, removed: true };
    }
    case "read_chat": {
      const chatId = expectString(args, "chatId");
      const path = `/api/v1/spaces/${config.spaceId}/chat/sessions/${encodeURIComponent(chatId)}`;
      const { session } = (await apiRequest(config, path)) as {
        session: ChatSessionSummary;
      };
      const { messages } = (await apiRequest(config, `${path}/messages?limit=200`)) as {
        messages: StoredChatMessage[];
      };
      return {
        id: session.id,
        title: session.title,
        messages: messages
          .filter((m) => m.role !== "tool" && m.content.trim())
          .map((m) => ({
            role: m.role,
            ...(m.authorId ? { authorId: m.authorId } : {}),
            content: m.content,
            at: new Date(m.createdAt).toISOString(),
          })),
      };
    }
    case "list_extensions": {
      const { extensions } = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/extensions`,
      )) as {
        extensions: Array<{
          id: string;
          name: string;
          description?: string;
          enabled: boolean;
          jobs?: JobDefinition[];
        }>;
      };
      return {
        extensions: extensions
          .filter((ext) => ext.enabled)
          .map(({ id, name, description, jobs }) => ({
            id,
            name,
            description,
            jobs: (jobs ?? []).map(({ entry: _entry, ...job }) => job),
          })),
      };
    }
    case "run_extension_job": {
      const extensionId = expectString(args, "extensionId");
      const jobId = expectString(args, "jobId");
      const inputs = expectObject(args, "inputs", { optional: true });
      const node = expectString(args, "node", { optional: true });
      const body: Record<string, unknown> = { extensionId, jobId };
      if (inputs) body.inputs = inputs;
      if (node) body.node = node;
      const response = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/jobs/run`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify(body),
        },
      )) as {
        outputs?: Record<string, unknown>;
        logs?: string[];
      };
      const outputs: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(response.outputs ?? {})) {
        const typed = value as {
          type?: string;
          url?: string;
          value?: unknown;
        } | null;
        if (typed?.type === "file" || typed?.type === "blob") outputs[key] = typed.url;
        else if (typed?.type === "text") outputs[key] = typed.value;
        else outputs[key] = value;
      }
      return { outputs, logs: response.logs ?? [] };
    }
    case "schedule_workflow": {
      const documentId = expectString(args, "documentId");
      const cronExpression = expectString(args, "cronExpression");
      const timezone = expectString(args, "timezone", { optional: true });
      const inputs = expectObject(args, "inputs", { optional: true });
      const enabled = typeof args.enabled === "boolean" ? args.enabled : undefined;
      const body: Record<string, unknown> = { documentId, cronExpression };
      if (timezone) body.timezone = timezone;
      if (inputs) body.inputs = inputs;
      if (enabled !== undefined) body.enabled = enabled;
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/workflows/schedules`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify(body),
        },
      );
    }
    case "create_agent_trigger": {
      const body: Record<string, unknown> = { prompt: expectString(args, "prompt") };
      for (const key of ["runAt", "cronExpression", "timezone", "sessionId", "topic"]) {
        const value = expectString(args, key, { optional: true });
        if (value) body[key] = value;
      }
      if (body.topic && !body.sessionId)
        body.sessionId = botChannelOf(config) ?? undefined;
      const match = expectObject(args, "match", { optional: true });
      if (match) body.match = match;
      if (typeof args.quiet === "boolean") body.quiet = args.quiet;
      return await apiRequest(config, `/api/v1/spaces/${config.spaceId}/agent-triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }
    case "list_agent_triggers": {
      return await apiRequest(config, `/api/v1/spaces/${config.spaceId}/agent-triggers`);
    }
    case "delete_agent_trigger": {
      const triggerId = expectString(args, "triggerId");
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/agent-triggers/${encodeURIComponent(triggerId)}`,
        { method: "DELETE" },
      );
    }
    case "list_workflow_schedules": {
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/workflows/schedules`,
      );
    }
    case "delete_workflow_schedule": {
      const scheduleId = expectString(args, "scheduleId");
      return await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/workflows/schedules/${encodeURIComponent(scheduleId)}`,
        { method: "DELETE", headers: { Origin: new URL(config.apiUrl).origin } },
      );
    }
    case "integration_api_request": {
      const provider = expectString(args, "provider");
      const path = expectString(args, "path");
      const method = expectString(args, "method", { optional: true });
      const headers = expectObject(args, "headers", { optional: true });
      const body = expectString(args, "body", { optional: true });
      const response = (await apiRequest(
        config,
        `/api/v1/spaces/${config.spaceId}/integrations/${encodeURIComponent(provider)}/proxy`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: new URL(config.apiUrl).origin,
          },
          body: JSON.stringify({ method, path, headers, body }),
        },
      )) as { headers: Record<string, string>; body: string };
      const isJson = response.headers["content-type"]?.includes("json") && response.body;
      return isJson ? { ...response, body: JSON.parse(response.body) } : response;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
