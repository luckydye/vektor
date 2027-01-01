/* tslint:disable */
/* eslint-disable */

/**
 * A stream read chunk by chunk from JavaScript.
 */
export class CoreBody {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    close(): Promise<void>;
    next(): Promise<Uint8Array | undefined>;
}

export class CorePlatform {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    blobDeleteAll(store: string, space_id: string): Promise<void>;
    blobDelete(store: string, space_id: string, key: string): Promise<void>;
    blobList(store: string, space_id: string, prefix?: string | null, cursor?: string | null, limit?: number | null): Promise<string>;
    /**
     * Returns the new etag, or nothing when the condition did not hold.
     */
    blobPutConditional(store: string, space_id: string, key: string, data: Uint8Array, if_match?: string | null): Promise<string | undefined>;
    blobPutHashed(store: string, space_id: string, extension: string, body: Function): Promise<string>;
    blobPutStream(store: string, space_id: string, key: string, body: Function): Promise<void>;
    blobPut(store: string, space_id: string, key: string, data: Uint8Array): Promise<void>;
    /**
     * `start` and `end` are inclusive and given together, or omitted for the whole blob.
     */
    blobReadStream(store: string, space_id: string, key: string, start?: number | null, end?: number | null): Promise<CoreBody | undefined>;
    blobRead(store: string, space_id: string, key: string): Promise<Uint8Array | undefined>;
    blobRedirectUrl(store: string, space_id: string, key: string): Promise<string | undefined>;
    blobStat(store: string, space_id: string, key: string): Promise<string | undefined>;
    createSpaceId(): string;
    createSpace(id: string, name: string, slug: string, actor: string, preferences?: string | null, limits?: string | null): Promise<string>;
    /**
     * Embeds a query once for a search over several spaces.
     */
    embedQuery(query: string): Promise<Float64Array | undefined>;
    /**
     * `settings` holds what the native core reads from its environment.
     */
    static open(sql: any | null | undefined, blobs: any, transforms: any, on_change: Function, embedding_model: string, embed: Function, settings: object): CorePlatform;
    space(space_id: string, actor?: string | null, limits?: string | null): Promise<CoreSpace>;
}

export class CoreSpace {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    invoke(method: string, args?: string | null): Promise<string>;
    read(): Promise<string | undefined>;
    /**
     * Stores a file under its content hash and indexes it.
     */
    storeUpload(original_name: string, reference_id: string | null | undefined, mime_type: string | null | undefined, body: Function, limits?: string | null): Promise<string>;
    txInvoke(tx_id: number, method: string, args?: string | null): Promise<string>;
    /**
     * Runs `callback` with the ID of an open transaction and waits for the promise it returns.
     */
    tx(callback: Function): Promise<void>;
    update(name: string, slug: string, preferences?: string | null): Promise<string | undefined>;
}

export function deserializeDoc(format: string, content: string): Uint8Array;

export function isSafeUploadPath(path: string): boolean;

export function serializeDoc(format: string, update: Uint8Array, sanitize?: boolean | null): string;

export function uploadKeyFromUrl(space_id: string, url?: string | null): string | undefined;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_corebody_free: (a: number, b: number) => void;
    readonly __wbg_coreplatform_free: (a: number, b: number) => void;
    readonly __wbg_corespace_free: (a: number, b: number) => void;
    readonly corebody_close: (a: number) => number;
    readonly corebody_next: (a: number) => number;
    readonly coreplatform_blobDelete: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly coreplatform_blobDeleteAll: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly coreplatform_blobList: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
    readonly coreplatform_blobPut: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => number;
    readonly coreplatform_blobPutConditional: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
    readonly coreplatform_blobPutHashed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly coreplatform_blobPutStream: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly coreplatform_blobRead: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly coreplatform_blobReadStream: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
    readonly coreplatform_blobRedirectUrl: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly coreplatform_blobStat: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly coreplatform_createSpace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => number;
    readonly coreplatform_createSpaceId: (a: number, b: number) => void;
    readonly coreplatform_embedQuery: (a: number, b: number, c: number) => number;
    readonly coreplatform_open: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly coreplatform_space: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly corespace_invoke: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly corespace_read: (a: number) => number;
    readonly corespace_storeUpload: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
    readonly corespace_tx: (a: number, b: number) => number;
    readonly corespace_txInvoke: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly corespace_update: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly deserializeDoc: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly isSafeUploadPath: (a: number, b: number) => number;
    readonly serializeDoc: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly uploadKeyFromUrl: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly __wasm_bindgen_func_elem_2602: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_3252: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_5346: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export5: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
