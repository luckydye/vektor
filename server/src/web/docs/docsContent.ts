const HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

function markMethods(root: ShadowRoot): void {
  for (const code of root.querySelectorAll("h3 > code")) {
    const [method, ...rest] = (code.textContent ?? "").split(" ");
    if (!method || !HTTP_METHODS.has(method)) continue;

    const chip = document.createElement("span");
    chip.className = "http-method";
    chip.dataset.method = method.toLowerCase();
    chip.textContent = method;

    code.textContent = "";
    code.append(chip);
    if (rest.length > 0) code.append(document.createTextNode(rest.join(" ")));
  }
}

function addHeadingAnchors(root: ShadowRoot): void {
  for (const heading of root.querySelectorAll("h2[id], h3[id], h4[id]")) {
    const anchor = document.createElement("a");
    anchor.className = "heading-anchor";
    anchor.href = `#${heading.id}`;
    anchor.textContent = "#";
    anchor.setAttribute("aria-label", `Link to ${heading.textContent ?? heading.id}`);
    heading.append(anchor);
  }
}

function wrapTables(root: ShadowRoot): void {
  for (const table of root.querySelectorAll("table")) {
    if (table.parentElement?.classList.contains("table-scroll")) continue;
    const wrap = document.createElement("div");
    wrap.className = "table-scroll";
    if (table.querySelector("th")?.textContent?.trim() === "Method") {
      wrap.dataset.columns = "endpoints";
    }
    table.replaceWith(wrap);
    wrap.append(table);
  }
}

function copyLabel(button: HTMLButtonElement, label: string, copied: boolean): void {
  button.textContent = label;
  button.dataset.copied = String(copied);
}

function panelLabel(pre: HTMLPreElement, previousWasRequest: boolean): string {
  const language = pre.getAttribute("data-language") ?? "code";
  if (language === "bash" && (pre.textContent ?? "").trimStart().startsWith("curl")) {
    return "Request";
  }
  if (language === "http") return "Response";
  return previousWasRequest ? "Response" : language;
}

function buildCodePanels(root: ShadowRoot): void {
  let previousWasRequest = false;

  for (const pre of root.querySelectorAll("pre")) {
    if (pre.parentElement?.classList.contains("code-panel")) continue;

    const panel = document.createElement("div");
    panel.className = "code-panel";

    const bar = document.createElement("div");
    bar.className = "code-panel-bar";

    const label = panelLabel(pre, previousWasRequest);
    previousWasRequest = label === "Request";

    const language = document.createElement("span");
    language.className = "code-panel-lang";
    language.textContent = label;

    const copy = document.createElement("button");
    copy.type = "button";
    copyLabel(copy, "Copy", false);
    copy.className = "code-panel-copy";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.textContent ?? "");
        copyLabel(copy, "Copied", true);
      } catch {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        copyLabel(copy, "Selected", false);
      }
      setTimeout(() => copyLabel(copy, "Copy", false), 1600);
    });

    bar.append(language, copy);
    pre.replaceWith(panel);
    panel.append(bar, pre);
  }
}

function groupEndpoints(root: ShadowRoot): void {
  const isPanel = (element: Element | undefined) =>
    element?.classList.contains("code-panel") ?? false;

  for (const heading of root.querySelectorAll("h3")) {
    if (!heading.querySelector(".http-method")) continue;

    const body: Element[] = [];
    for (
      let node = heading.nextElementSibling;
      node && node.tagName !== "H2" && node.tagName !== "H3";
      node = node.nextElementSibling
    ) {
      body.push(node);
    }

    const section = document.createElement("section");
    section.className = "endpoint";
    const description = document.createElement("div");
    description.className = "endpoint-doc";
    const samples = document.createElement("div");
    samples.className = "endpoint-samples";

    heading.replaceWith(section);
    description.append(heading);
    body.forEach((element, index) => {
      const isCaption = element.tagName === "P" && isPanel(body[index + 1]);
      (isPanel(element) || isCaption ? samples : description).append(element);
    });

    if (samples.children.length === 0) section.dataset.samples = "none";
    section.append(description, samples);
  }
}

function handleAnchorClicks(root: ShadowRoot): void {
  root.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.('a[href^="#"]');
    if (!link) return;
    const hash = link.getAttribute("href") ?? "";
    if (hash.length < 2) return;

    event.preventDefault();
    history.pushState(null, "", hash);
    root.getElementById(hash.slice(1))?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  });
}

const shadowRoot = document.querySelector("docs-content")?.shadowRoot;
if (shadowRoot) {
  markMethods(shadowRoot);
  addHeadingAnchors(shadowRoot);
  wrapTables(shadowRoot);
  buildCodePanels(shadowRoot);
  groupEndpoints(shadowRoot);
  handleAnchorClicks(shadowRoot);
}

export {};
