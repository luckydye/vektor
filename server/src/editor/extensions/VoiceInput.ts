import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { useToast } from "#composeables/useToast.ts";
import {
  CaptureError,
  type Recording,
  transcribeRecording,
  VoiceCapture,
} from "#transcribe/capture.ts";
import { warmOnDevice } from "#transcribe/on-device.ts";

/**
 * Push-to-talk dictation for the document editor.
 *
 * `Mod-Shift-Space` starts recording, the same shortcut (or `Enter`) stops and
 * inserts the transcript, `Escape` throws the take away. Text lands in a
 * single transaction, so one undo removes the whole dictation instead of
 * replaying it word by word.
 *
 * The shortcut is deliberately reachable while typing: people dictate
 * mid-sentence, not only into an empty document. Any toolbar button can call
 * the `toggleDictation` command instead.
 */

interface VoiceInputOptions {
  /** ISO language hint passed to the server, e.g. "de". */
  language?: string;
  /** Hard cap for a single take. */
  maxDurationMs?: number;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    voiceInput: {
      /** Start or finish a dictation take. */
      toggleDictation: () => ReturnType;
    };
  }
}

const PLUGIN_KEY = new PluginKey("voiceInput");

type DictationState = "idle" | "starting" | "recording" | "transcribing";

/** Only one take can run at a time across every editor on the page. */
let activeController: DictationController | null = null;
const controllers = new WeakMap<Editor, DictationController>();

function controllerFor(editor: Editor, options: VoiceInputOptions): DictationController {
  let controller = controllers.get(editor);
  if (!controller) {
    controller = new DictationController(editor, options);
    controllers.set(editor, controller);
  }
  return controller;
}

class DictationController {
  #editor: Editor;
  #options: VoiceInputOptions;
  #state: DictationState = "idle";
  #capture: VoiceCapture | null = null;
  #pill: HTMLElement | null = null;
  #dot: HTMLElement | null = null;
  #label: HTMLElement | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(editor: Editor, options: VoiceInputOptions) {
    this.#editor = editor;
    this.#options = options;
  }

  get state(): DictationState {
    return this.#state;
  }

  async toggle(): Promise<void> {
    if (this.#state === "recording") {
      await this.finish();
    } else if (this.#state === "idle") {
      await this.start();
    }
  }

  async start(): Promise<void> {
    if (this.#state !== "idle") return;
    // Starting a take elsewhere must not leave two microphones open.
    if (activeController && activeController !== this) activeController.cancel();
    activeController = this;
    this.#state = "starting";
    this.#showPill("Starting microphone…");

    // Fetch and load the on-device model while the user is still speaking.
    warmOnDevice(this.#options.language);

    try {
      this.#capture = await VoiceCapture.start({
        maxDurationMs: this.#options.maxDurationMs ?? 180_000,
        onLevel: (level) => this.#setLevel(level),
        onMaxDuration: () => void this.finish(),
      });
    } catch (error) {
      this.#reset();
      const message =
        error instanceof CaptureError ? error.message : "could not start the microphone";
      useToast().error(message);
      return;
    }

    if (this.#state !== "starting") {
      // Cancelled while the browser was still asking for permission.
      this.#capture.cancel();
      this.#capture = null;
      return;
    }

    this.#state = "recording";
    this.#setLabel("Listening… 0:00");
    this.#timer = setInterval(() => {
      const seconds = Math.floor((this.#capture?.elapsedMs ?? 0) / 1000);
      this.#setLabel(`Listening… 0:${String(seconds).padStart(2, "0")}`);
    }, 500);
  }

  async finish(): Promise<void> {
    if (this.#state !== "recording" || !this.#capture) return;
    this.#state = "transcribing";
    this.#stopTimer();
    this.#setLabel("Transcribing…");
    this.#setLevel(0);

    let recording: Recording;
    try {
      recording = await this.#capture.stop();
    } catch (error) {
      this.#reset();
      const message =
        error instanceof CaptureError ? error.message : "the recording failed";
      useToast().error(message);
      return;
    } finally {
      this.#capture = null;
    }

    try {
      const result = await transcribeRecording(recording, {
        language: this.#options.language,
      });
      const text = result.text.trim();
      if (text) {
        this.#editor.chain().focus().insertContent(text).run();
      } else {
        useToast().show("Nothing was recognised", "info");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "transcription failed";
      useToast().error(message);
    } finally {
      this.#reset();
    }
  }

  cancel(): void {
    if (this.#state === "idle") return;
    this.#state = "idle";
    this.#capture?.cancel();
    this.#capture = null;
    this.#reset();
  }

  destroy(): void {
    this.cancel();
    this.#hidePill();
    controllers.delete(this.#editor);
  }

  /** Keep the status pill next to the caret while the document scrolls. */
  reposition(): void {
    if (this.#state !== "recording" && this.#state !== "transcribing") return;
    this.#position();
  }

  #reset(): void {
    this.#state = "idle";
    this.#stopTimer();
    this.#hidePill();
    if (activeController === this) activeController = null;
  }

  #stopTimer(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #showPill(label: string): void {
    if (typeof document === "undefined") return;
    if (!this.#pill) {
      const pill = document.createElement("div");
      pill.dataset.vektor = "voice-pill";
      pill.style.cssText = [
        "position:fixed",
        "z-index:2147483000",
        "display:flex",
        "align-items:center",
        "gap:8px",
        "padding:6px 12px",
        "border-radius:999px",
        "font:500 12px/1.4 ui-sans-serif,system-ui,sans-serif",
        "color:#fafafa",
        "background:rgba(17,17,19,.92)",
        "box-shadow:0 6px 24px rgba(0,0,0,.28)",
        "pointer-events:none",
        "transition:opacity .12s ease",
        "opacity:0",
      ].join(";");

      const dot = document.createElement("span");
      dot.style.cssText = [
        "width:8px",
        "height:8px",
        "border-radius:50%",
        "background:#71717a",
        "transition:transform .08s linear,background .2s",
      ].join(";");

      const labelElement = document.createElement("span");
      labelElement.textContent = label;

      pill.append(dot, labelElement);
      document.body.append(pill);
      this.#pill = pill;
      this.#dot = dot;
      this.#label = labelElement;
      requestAnimationFrame(() => {
        if (this.#pill) this.#pill.style.opacity = "1";
      });
    }

    this.#setLabel(label);
    this.#position();
    this.#pill.style.opacity = "1";
  }

  #position(): void {
    if (!this.#pill) return;
    const view = this.#editor.view;
    const coords = view.coordsAtPos(view.state.selection.from);
    const width = this.#pill.offsetWidth || 160;
    const left = Math.min(Math.max(8, coords.left), window.innerWidth - width - 8);
    this.#pill.style.left = `${Math.round(left)}px`;
    this.#pill.style.top = `${Math.round(coords.bottom + 8)}px`;
  }

  #hidePill(): void {
    const pill = this.#pill;
    if (!pill) return;
    pill.style.opacity = "0";
    setTimeout(() => pill.remove(), 150);
    this.#pill = null;
    this.#dot = null;
    this.#label = null;
  }

  #setLabel(text: string): void {
    if (this.#label) this.#label.textContent = text;
  }

  #setLevel(level: number): void {
    if (!this.#dot) return;
    this.#dot.style.transform = `scale(${1 + Math.min(1, level) * 1.6})`;
    this.#dot.style.background = level > 0.02 ? "#f43f5e" : "#71717a";
  }
}

const isMac = () =>
  typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);

export const VoiceInput = Extension.create<VoiceInputOptions>({
  name: "voiceInput",

  addOptions() {
    return { language: undefined, maxDurationMs: 180_000 };
  },

  addCommands() {
    return {
      toggleDictation:
        () =>
        ({ editor }) => {
          void controllerFor(editor, this.options).toggle();
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;

    return [
      new Plugin({
        key: PLUGIN_KEY,
        view: () => ({
          update: () => {
            controllers.get(editor)?.reposition();
          },
          destroy: () => {
            controllers.get(editor)?.destroy();
          },
        }),
        props: {
          handleKeyDown: (_view, event) => {
            const mod = isMac() ? event.metaKey : event.ctrlKey;

            if (mod && event.shiftKey && event.code === "Space") {
              event.preventDefault();
              void controllerFor(editor, this.options).toggle();
              return true;
            }

            const controller = controllers.get(editor);
            if (!controller || controller.state !== "recording") return false;

            if (event.key === "Escape") {
              event.preventDefault();
              controller.cancel();
              return true;
            }

            if (event.key === "Enter") {
              event.preventDefault();
              void controller.finish();
              return true;
            }

            return false;
          },
        },
      }),
    ];
  },
});
