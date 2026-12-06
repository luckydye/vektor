import type { Model } from "@ironcalc/wasm";
import {
  type RemoteSelection,
  type SheetSelection,
  Spreadsheet,
  spreadsheetStyles,
} from "@vektorapp/spreadsheet";
import { onCleanup, onMount } from "solid-js";
import { render } from "solid-js/web";
import { createTranslator } from "#utils/lang.ts";

interface Props {
  lang: string;
  model: Model;
  canEdit: boolean;
  onChange: () => void;
  remoteRevision: () => number;
  remoteSelections: () => RemoteSelection[];
  onSelectionChange: (selection: SheetSelection) => void;
  onUndo?: () => void;
  onRedo?: () => void;
}

let sheet: CSSStyleSheet | undefined;

function adoptStyles(shadow: ShadowRoot): void {
  if (typeof CSSStyleSheet !== "undefined" && "replaceSync" in CSSStyleSheet.prototype) {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(spreadsheetStyles);
    }
    shadow.adoptedStyleSheets = [sheet];
    return;
  }
  const element = document.createElement("style");
  element.textContent = spreadsheetStyles;
  shadow.append(element);
}

export function SpreadsheetHost(props: Props) {
  let host!: HTMLDivElement;

  onMount(() => {
    const shadow = host.attachShadow({ mode: "open" });
    adoptStyles(shadow);
    const t = createTranslator(props.lang);
    const dispose = render(
      () => (
        <Spreadsheet
          t={t}
          model={props.model}
          canEdit={props.canEdit}
          onChange={props.onChange}
          remoteRevision={props.remoteRevision}
          remoteSelections={props.remoteSelections}
          onSelectionChange={props.onSelectionChange}
          onUndo={props.onUndo}
          onRedo={props.onRedo}
          shadowRoot={shadow}
        />
      ),
      shadow,
    );
    onCleanup(dispose);
  });

  return <div class="spreadsheet-host" ref={host} />;
}
