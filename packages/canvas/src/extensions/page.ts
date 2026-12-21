import { iconMarkup } from "#canvas-lib/icons.ts";
import {
  type CanvasRepositoryRevision,
  type CanvasRepositoryVersion,
  canvasPlatform,
} from "#canvas-lib/platform.ts";
import { CanvasElementBase } from "#canvas-lib/runtime/elementBase.ts";
import type {
  CanvasExtensionHost,
  CanvasPoint,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";

type RepositoryPage = {
  spaceId: string;
  documentId: string;
  path: string;
  /** `null` follows the newest commit. */
  commit: string | null;
};

type UploadedPage = { src: string };

function pageField(shape: CanvasShape, key: string): string {
  const value = shape.data[key];
  return typeof value === "string" ? value : "";
}

function repositoryPage(shape: CanvasShape): RepositoryPage | null {
  const documentId = pageField(shape, "documentId");
  if (!documentId) return null;
  return {
    documentId,
    spaceId: pageField(shape, "spaceId"),
    path: pageField(shape, "path"),
    commit: pageField(shape, "commit") || null,
  };
}

function pageTitle(shape: CanvasShape): string {
  return pageField(shape, "title") || pageField(shape, "path");
}

function uploadedPageUrl(src: string): string {
  const url = new URL(src, location.href);
  if (url.origin !== location.origin) {
    throw new Error("Only pages uploaded to this workspace can be shown");
  }
  url.searchParams.set("preview", "1");
  return url.href;
}

async function openPage(shape: CanvasShape, host: CanvasExtensionHost) {
  const page = repositoryPage(shape);
  if (!page) {
    host.openUrl(uploadedPageUrl(pageField(shape, "src")));
    return;
  }
  host.openUrl((await canvasPlatform().repositories.revision(page)).url);
}

function positionBeside(shape: CanvasShape, host: CanvasExtensionHost): CanvasPoint {
  const { y, width, height } = shape.frame;
  const gap = 40;
  let x = shape.frame.x + width + gap;
  // Every page found covers the probed centre, so x always moves right.
  for (;;) {
    const taken = host.shapeAt({ x: x + width / 2, y: y + height / 2 }, shape.id);
    if (taken?.type !== "page") return { x, y };
    x = taken.frame.x + taken.frame.width + gap;
  }
}

function insertBeside(
  shape: CanvasShape,
  commit: string | null,
  host: CanvasExtensionHost,
) {
  host.insertShape({
    id: `shape-${crypto.randomUUID()}`,
    type: "page",
    frame: { ...shape.frame, ...positionBeside(shape, host) },
    style: { ...shape.style },
    data: { ...shape.data, commit },
    updatedAt: Date.now(),
  });
}

export const CanvasPage = CanvasElement.create({
  name: "page",

  addDefaults() {
    return {
      size: { width: 1280, height: 840 },
      minSize: { width: 320, height: 240 },
      style: { color: "transparent" },
      data: {},
    };
  },

  isValid: (shape) => Boolean(pageField(shape, "documentId") || pageField(shape, "src")),

  addRender() {
    return {
      dom: () => true,
      tag: "canvas-page",
      cursor: () => "move",
    };
  },

  addBehavior() {
    return { transform: { move: true, resize: "box" as const, rotate: false } };
  },

  addEvents() {
    return {
      data: (_shape, host) => ({ host, canEdit: host.canEdit() }),
      doubleClick: (_shape, _host, article) => {
        const element = article?.querySelector("canvas-page");
        if (!(element instanceof CanvasPageElement)) {
          throw new Error("A page has no mounted element");
        }
        element.setActive(true);
      },
    };
  },

  contextMenu(shape, host) {
    return [
      {
        id: "open-page",
        label: "Open page",
        icon: iconMarkup("document"),
        run: () => void openPage(shape, host).catch(host.reportError),
      },
    ];
  },

  parseData(data, context) {
    if (typeof data.documentId === "string") {
      return {
        ...data,
        spaceId: data.spaceId ?? context.defaultSpaceId,
        path: data.path ?? "index.html",
      };
    }
    return {
      ...data,
      src:
        typeof data.src === "string" && data.src.startsWith("/")
          ? `${context.currentOrigin}${data.src}`
          : data.src,
    };
  },
});

export function isHtmlFile(filename: string): boolean {
  return /\.html?$/i.test(filename);
}

export function createPageShape(params: {
  at: CanvasPoint;
  title: string;
  source: RepositoryPage | UploadedPage;
}): CanvasShape {
  const { size, style } = CanvasPage.defaults;
  return {
    id: `shape-${crypto.randomUUID()}`,
    type: "page",
    frame: {
      x: Math.round(params.at.x - size.width / 2),
      y: Math.round(params.at.y - size.height / 2),
      ...size,
      rotation: 0,
    },
    style: { ...style },
    data: { ...params.source, title: params.title },
    updatedAt: Date.now(),
  };
}

function versionLabel(version: CanvasRepositoryVersion): string {
  return `${version.shortOid} · ${version.subject}`;
}

function headerButton(className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.addEventListener("pointerdown", (event) => event.stopPropagation());
  button.addEventListener("dblclick", (event) => event.stopPropagation());
  return button;
}

class CanvasPageElement extends CanvasElementBase {
  readonly root = document.createElement("div");
  readonly heading = document.createElement("div");
  readonly stage = document.createElement("div");
  readonly versionButton = headerButton("canvas-page-button canvas-page-version");
  readonly compareButton = headerButton("canvas-page-button");
  readonly interactButton = headerButton("canvas-page-button");

  active = false;
  revision: CanvasRepositoryRevision | null = null;
  loadedKey: string | null = null;
  request = 0;
  unsubscribe: (() => void) | null = null;
  outsidePress: AbortController | null = null;

  protected mount() {
    this.root.className = "canvas-page";
    this.heading.className = "canvas-page-title";
    this.stage.className = "canvas-page-stage";

    const header = document.createElement("div");
    header.className = "canvas-page-header";
    header.append(
      this.heading,
      this.versionButton,
      this.compareButton,
      this.interactButton,
    );

    const body = document.createElement("div");
    body.className = "canvas-page-body";
    const shield = document.createElement("div");
    shield.className = "canvas-page-shield";
    shield.addEventListener("dblclick", () => this.setActive(true));
    body.append(this.stage, shield);

    this.versionButton.addEventListener("click", (event) =>
      this.pickVersion(event, (shape, commit, host) =>
        host.updateData(shape.id, { commit }),
      ),
    );
    this.compareButton.addEventListener("click", (event) =>
      this.pickVersion(event, insertBeside),
    );
    this.interactButton.addEventListener("click", () => this.setActive(!this.active));

    this.root.append(header, body);
    this.append(this.root);
  }

  protected update() {
    const { shapeData: shape, services, extra } = this;
    if (!this.isConnected || !shape || !services || !extra) return;
    const page = repositoryPage(shape);
    const editable =
      (extra as { canEdit: boolean }).canEdit && !shape.locked && page !== null;

    this.heading.textContent = pageTitle(shape);
    this.heading.title = pageTitle(shape);
    this.versionButton.hidden = page === null;
    this.versionButton.disabled = !editable;
    this.compareButton.hidden = !editable;
    this.compareButton.textContent = services.t("Compare");
    this.interactButton.textContent = services.t(this.active ? "Done" : "Interact");

    const key = JSON.stringify(page ?? pageField(shape, "src"));
    if (key !== this.loadedKey) {
      this.release();
      this.loadedKey = key;
      this.load(shape, page);
    }
    this.showVersion(page);
  }

  disconnectedCallback() {
    this.release();
    this.setActive(false);
    super.disconnectedCallback();
  }

  release() {
    this.request++;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.revision = null;
    this.loadedKey = null;
    this.stage.replaceChildren();
  }

  load(shape: CanvasShape, page: RepositoryPage | null) {
    if (!page) {
      try {
        this.showPage(uploadedPageUrl(pageField(shape, "src")));
      } catch (error) {
        this.showError(error);
      }
      return;
    }
    if (page.commit === null) {
      this.unsubscribe = canvasPlatform().repositories.subscribe(
        page.spaceId,
        page.documentId,
        () => void this.loadRevision(page),
      );
    }
    void this.loadRevision(page);
  }

  async loadRevision(page: RepositoryPage) {
    const request = ++this.request;
    try {
      const revision = await canvasPlatform().repositories.revision(page);
      if (request !== this.request || revision.oid === this.revision?.oid) return;
      this.revision = revision;
      this.showPage(revision.url);
      this.showVersion(page);
    } catch (error) {
      if (request !== this.request) return;
      this.revision = null;
      this.showError(error);
      this.showVersion(page);
    }
  }

  showVersion(page: RepositoryPage | null) {
    if (!page || !this.services) return;
    const { revision } = this;
    const latest = this.services.t("Latest");
    if (page.commit === null) {
      this.versionButton.textContent = revision
        ? `${latest} · ${revision.shortOid}`
        : latest;
    } else {
      this.versionButton.textContent = revision ? versionLabel(revision) : page.commit;
    }
    this.versionButton.title = revision ? versionLabel(revision) : "";
  }

  /** A fresh iframe per page keeps version changes out of the browser history. */
  showPage(url: string) {
    const frame = document.createElement("iframe");
    frame.className = "canvas-page-frame";
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups");
    frame.loading = "lazy";
    frame.title = this.heading.title;
    frame.src = url;
    this.stage.replaceChildren(frame);
  }

  showError(error: unknown) {
    const message = document.createElement("div");
    message.className = "canvas-page-error";
    message.textContent = error instanceof Error ? error.message : String(error);
    this.stage.replaceChildren(message);
  }

  setActive(active: boolean) {
    this.active = active;
    this.root.classList.toggle("active", active);
    this.outsidePress?.abort();
    this.outsidePress = null;
    if (active) {
      this.outsidePress = new AbortController();
      document.addEventListener(
        "pointerdown",
        (event) => {
          if (!event.composedPath().includes(this)) this.setActive(false);
        },
        { capture: true, signal: this.outsidePress.signal },
      );
    }
    this.update();
  }

  async pickVersion(
    event: MouseEvent,
    apply: (shape: CanvasShape, commit: string | null, host: CanvasExtensionHost) => void,
  ) {
    const { shapeData: shape, services, extra } = this;
    const page = shape && repositoryPage(shape);
    if (!shape || !page || !services || !extra) {
      throw new Error("Versions belong to a repository page");
    }
    const { host } = extra as { host: CanvasExtensionHost };
    const at = { clientX: event.clientX, clientY: event.clientY };
    try {
      const versions = await canvasPlatform().repositories.versions(
        page.spaceId,
        page.documentId,
      );
      if (!this.isConnected) return;
      host.openMenu(at, [
        {
          id: "latest",
          label: services.t("Latest"),
          checked: page.commit === null,
          run: () => apply(shape, null, host),
        },
        ...versions.map((version) => ({
          id: version.oid,
          label: versionLabel(version),
          checked: page.commit !== null && version.oid === this.revision?.oid,
          run: () => apply(shape, version.oid, host),
        })),
      ]);
    } catch (error) {
      host.reportError(error);
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("canvas-page")) {
  customElements.define("canvas-page", CanvasPageElement);
}
