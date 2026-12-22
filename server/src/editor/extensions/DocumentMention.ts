import { Node } from "@tiptap/core";
import { isSafeUrlValue } from "#utils/html.ts";
import { nodeFromSpec } from "./specSchema.ts";

export const DocumentMention = Node.create({
  name: "documentMention",
  ...nodeFromSpec("documentMention"),
});

if (
  typeof customElements !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  !customElements.get("document-mention")
) {
  customElements.define(
    "document-mention",
    class DocumentMentionElement extends HTMLElement {
      connectedCallback() {
        this.setAttribute("role", "link");
        this.setAttribute("tabindex", "0");
        this.addEventListener("click", this.handleClick);
        this.addEventListener("keydown", this.handleKeyDown);
      }

      disconnectedCallback() {
        this.removeEventListener("click", this.handleClick);
        this.removeEventListener("keydown", this.handleKeyDown);
      }

      private handleClick = (event: MouseEvent) => {
        if (event.button !== 0) return;
        this.openDocument(event);
      };

      private handleKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        this.openDocument(event);
      };

      private openDocument(event: MouseEvent | KeyboardEvent) {
        let href = this.getAttribute("data-href");
        if (href?.startsWith("doc:")) {
          if (this.isContentEditable) return;
          const id = href.slice("doc:".length);
          const open = new CustomEvent("document-mention-open", {
            detail: { id, title: this.textContent },
            bubbles: true,
            composed: true,
            cancelable: true,
          });
          const newTab =
            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
          if (!newTab && !this.dispatchEvent(open)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const spaceSlug = window.location.pathname.split("/").filter(Boolean)[0];
          href = `/${spaceSlug}/doc/${encodeURIComponent(id)}`;
        }
        if (!href) return;

        if (!isSafeUrlValue(href)) return;
        let target: URL;
        try {
          target = new URL(href, window.location.href);
        } catch {
          return;
        }
        if (target.origin !== window.location.origin) return;

        event.preventDefault();
        event.stopPropagation();
        window.open(target.href, "_blank", "noopener");
      }
    },
  );
}
