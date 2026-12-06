function createFigmaEmbedUrl(figmaUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(figmaUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname !== "figma.com" && !url.hostname.endsWith(".figma.com")) return null;
  url.protocol = "https:";
  url.hostname = "embed.figma.com";
  url.searchParams.set("embed-host", "vektor");
  url.searchParams.set("page-selector", "false");
  url.searchParams.set("footer", "false");
  return url.toString();
}

if (typeof customElements !== "undefined" && !customElements.get("figma-embed")) {
  customElements.define(
    "figma-embed",
    class extends HTMLElement {
      connectedCallback() {
        const figmaUrl = this.dataset.figmaUrl;
        if (!figmaUrl) return;

        const src = createFigmaEmbedUrl(figmaUrl);
        if (!src) return;

        const height = Number(this.getAttribute("height")) || 450;

        const shadow = this.attachShadow({ mode: "open" });
        shadow.innerHTML = `<style>
:host {
  display: block;
  height: ${height}px;
  border: 1px solid #e5e7eb;
  border-radius: var(--radius-xl);
  overflow: hidden;
}
iframe {
  width: 100%;
  height: 100%;
  display: block;
  border: none;
}
</style>`;

        const iframe = document.createElement("iframe");
        iframe.src = src;
        iframe.setAttribute("allowfullscreen", "true");

        shadow.appendChild(iframe);
      }
    },
  );
}

export {};
