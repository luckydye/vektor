/* tslint:disable */
/* eslint-disable */

export class PdfInspection {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    markdown: string;
    needsOcr: boolean;
    pageCount: number;
    pdfType: string;
}

export class PdfPage {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    height: number;
    pageCount: number;
    png: Uint8Array;
    width: number;
}

export function __wbg_reset_state(): void;

export function inspect(bytes: Uint8Array): PdfInspection;

export function renderPage(bytes: Uint8Array, page: number, max_width: number): PdfPage;

/**
 * Empty, but the generated `__wbg_reset_state` calls it.
 */
export function start(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_get_pdfinspection_markdown: (a: number, b: number) => void;
    readonly __wbg_get_pdfinspection_needsOcr: (a: number) => number;
    readonly __wbg_get_pdfinspection_pageCount: (a: number) => number;
    readonly __wbg_get_pdfinspection_pdfType: (a: number, b: number) => void;
    readonly __wbg_get_pdfpage_height: (a: number) => number;
    readonly __wbg_get_pdfpage_pageCount: (a: number) => number;
    readonly __wbg_get_pdfpage_png: (a: number, b: number) => void;
    readonly __wbg_get_pdfpage_width: (a: number) => number;
    readonly __wbg_pdfinspection_free: (a: number, b: number) => void;
    readonly __wbg_pdfpage_free: (a: number, b: number) => void;
    readonly __wbg_set_pdfinspection_markdown: (a: number, b: number, c: number) => void;
    readonly __wbg_set_pdfinspection_needsOcr: (a: number, b: number) => void;
    readonly __wbg_set_pdfinspection_pageCount: (a: number, b: number) => void;
    readonly __wbg_set_pdfinspection_pdfType: (a: number, b: number, c: number) => void;
    readonly __wbg_set_pdfpage_height: (a: number, b: number) => void;
    readonly __wbg_set_pdfpage_pageCount: (a: number, b: number) => void;
    readonly __wbg_set_pdfpage_png: (a: number, b: number, c: number) => void;
    readonly __wbg_set_pdfpage_width: (a: number, b: number) => void;
    readonly inspect: (a: number, b: number, c: number) => void;
    readonly renderPage: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly start: () => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export3: (a: number, b: number) => number;
    readonly __wbindgen_export4: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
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
