import { iconMarkup } from "#components/Icon.tsx";
import { escapeHtml, isSafeUrlValue } from "#utils/html.ts";

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "gif", "webp", "svg"];
const DOCUMENT_EXTENSIONS = ["docx", "doc", "pdf"];
const PRESENTATION_EXTENSIONS = ["pptx", "ppt"];
const SPREADSHEET_EXTENSIONS = ["xlsx", "xls", "csv"];
const ARCHIVE_EXTENSIONS = ["zip"];
const TEXT_EXTENSIONS = ["md", "txt"];
const MODEL_EXTENSIONS = ["obj", "gltf", "glb"];

type FileType =
  | "image"
  | "document"
  | "presentation"
  | "spreadsheet"
  | "archive"
  | "text"
  | "model"
  | "unknown";

function getFileExtension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() || "";
}

export function getFileType(filename: string): FileType {
  const ext = getFileExtension(filename);
  if (IMAGE_EXTENSIONS.includes(ext)) return "image";
  if (DOCUMENT_EXTENSIONS.includes(ext)) return "document";
  if (PRESENTATION_EXTENSIONS.includes(ext)) return "presentation";
  if (SPREADSHEET_EXTENSIONS.includes(ext)) return "spreadsheet";
  if (ARCHIVE_EXTENSIONS.includes(ext)) return "archive";
  if (TEXT_EXTENSIONS.includes(ext)) return "text";
  if (MODEL_EXTENSIONS.includes(ext)) return "model";
  return "unknown";
}

export const FILE_ICONS: Record<FileType, string> = {
  document: iconMarkup("document"),
  presentation: iconMarkup("presentation"),
  spreadsheet: iconMarkup("csv-file"),
  archive: iconMarkup("archive"),
  text: iconMarkup("file"),
  image: iconMarkup("image"),
  model: iconMarkup("file"),
  unknown: iconMarkup("file"),
};

export const FILE_COLORS: Record<FileType, string> = {
  document: "#2563eb",
  presentation: "#ea580c",
  spreadsheet: "#16a34a",
  archive: "#7c3aed",
  text: "#6b7280",
  image: "#16a34a",
  model: "#0891b2",
  unknown: "#6b7280",
};

if (
  typeof customElements !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  !customElements.get("file-attachment")
) {
  customElements.define(
    "file-attachment",
    class FileAttachmentElement extends HTMLElement {
      shadow: ShadowRoot;
      private previewRun = 0;

      static get observedAttributes() {
        return ["src", "filename"];
      }

      constructor() {
        super();
        this.shadow = this.attachShadow({ mode: "open" });
      }

      connectedCallback() {
        this.render();
      }

      attributeChangedCallback(_name: string, oldValue: string, newValue: string) {
        if (oldValue !== newValue) {
          this.render();
        }
      }

      render() {
        const run = ++this.previewRun;
        const src = this.safeSrc();
        const filename = this.getAttribute("filename") || "file";
        const safeFilename = escapeHtml(filename);
        const fileType = getFileType(filename);
        this.setAttribute("data-filetype", fileType);

        this.shadow.innerHTML = `
          <style>
            :host {
              display: inline-flex;
              flex-direction: column;
              border: 1px solid var(--color-line);
              border-radius: var(--radius-md);
              overflow: hidden;
              max-width: 300px;
              margin: 4px 0;
              background: var(--color-background, #fff);
              cursor: pointer;
              transition: box-shadow 0.2s;
            }
            :host(:hover) {
              box-shadow: 0 2px 8px rgba(0,0,0,0.1);
            }
            /* Let the model card grow past the default width when resized. */
            :host([data-filetype="model"]) {
              max-width: none;
            }
            .preview-area {
              flex: 1;
              display: flex;
              align-items: center;
              justify-content: center;
              background: var(--color-surface-sunken);
              padding: 16px;
              position: relative;
            }
            .preview-area.text-preview {
              align-items: flex-start;
            }
            .preview-area.model-preview {
              width: 280px;
              height: 200px;
              min-width: 160px;
              min-height: 120px;
              padding: 0;
              background: var(--color-surface-sunken);
              /* Native drag handle so the preview can be resized in-place. */
              resize: both;
              overflow: hidden;
            }
            .text-content {
              font-family: ui-monospace, monospace;
              font-size: 11px;
              line-height: 1.4;
              color: var(--color-ink-muted);
              margin: 0;
              padding: 0;
              white-space: pre-wrap;
              word-break: break-word;
              max-height: 150px;
              overflow: hidden;
              text-align: left;
              width: 100%;
            }
            .model-preview-img {
              display: block;
              width: 100%;
              height: 100%;
              object-fit: contain;
            }
            .icon-wrapper {
              width: 48px;
              height: 48px;
            }
            .icon-wrapper svg {
              width: 100%;
              height: 100%;
            }
            .info-bar {
              display: flex;
              align-items: center;
              gap: 8px;
              padding: 8px 12px;
              border-top: 1px solid var(--color-line);
              background: var(--color-background, #fff);
            }
            .icon-small {
              width: 16px;
              height: 16px;
              flex-shrink: 0;
            }
            .icon-small svg {
              width: 100%;
              height: 100%;
            }
            .filename {
              font-size: 13px;
              color: var(--color-ink-muted);
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
          </style>
          <div class="preview-area ${fileType === "text" ? "text-preview" : ""} ${fileType === "model" ? "model-preview" : ""}">
            ${this.previewMarkup(fileType, src)}
          </div>
          <div class="info-bar">
            <div class="icon-small" style="color: ${FILE_COLORS[fileType]}">${FILE_ICONS[fileType]}</div>
            <span class="filename" title="${safeFilename}">${safeFilename}</span>
          </div>
        `;

        this.removeEventListener("click", this.handleClick);
        this.addEventListener("click", this.handleClick);

        if (fileType === "text" && src) {
          this.loadTextPreview(src, run);
        }
        if (fileType === "model" && src) {
          const img = this.shadow.querySelector<HTMLImageElement>(".model-preview-img");
          img?.addEventListener("error", () => {
            const area = this.shadow.querySelector(".preview-area");
            if (area) {
              area.innerHTML = `<div class="icon-wrapper" style="color: ${FILE_COLORS[fileType]}">${FILE_ICONS[fileType]}</div>`;
            }
          });
        }
      }

      safeSrc(): string {
        const src = this.getAttribute("src") || "";
        return isSafeUrlValue(src) ? src : "";
      }

      previewMarkup(fileType: FileType, src: string): string {
        if (fileType === "text") {
          return `<pre class="text-content">Loading preview...</pre>`;
        }
        if (fileType === "model" && src) {
          const previewSrc = `${src}${src.includes("?") ? "&" : "?"}preview=1`;
          return `<img class="model-preview-img" src="${escapeHtml(previewSrc)}" alt="" loading="lazy" />`;
        }
        return `<div class="icon-wrapper" style="color: ${FILE_COLORS[fileType]}">${FILE_ICONS[fileType]}</div>`;
      }

      handleClick = (e: Event) => {
        e.preventDefault();
        const src = this.safeSrc();
        if (src) {
          window.open(src, "_blank");
        }
      };

      async loadTextPreview(src: string, run: number) {
        const previewEl = this.shadow.querySelector(".text-content");
        if (!previewEl) return;

        try {
          const response = await fetch(src);
          if (!response.ok) throw new Error("Failed to load");

          const text = await response.text();
          if (run !== this.previewRun) return;
          const preview = text.slice(0, 500);
          previewEl.textContent = preview + (text.length > 500 ? "\n..." : "");
        } catch {
          if (run === this.previewRun) previewEl.textContent = "Unable to load preview";
        }
      }

      disconnectedCallback() {
        this.removeEventListener("click", this.handleClick);
      }

      get src(): string | null {
        return this.getAttribute("src");
      }

      set src(value: string | null) {
        if (value) {
          this.setAttribute("src", value);
        } else {
          this.removeAttribute("src");
        }
      }

      get filename(): string | null {
        return this.getAttribute("filename");
      }

      set filename(value: string | null) {
        if (value) {
          this.setAttribute("filename", value);
        } else {
          this.removeAttribute("filename");
        }
      }
    },
  );
}
