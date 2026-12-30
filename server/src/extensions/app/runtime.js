/**
 * The "vektor" module of a sandboxed app. It runs inside the app's frame and reaches the space
 * through the port the page hands over, never on its own.
 */
import { html, nothing, render, svg } from "lit-html";
import "vektor/kit";

export { html, nothing, svg };

const CHANGE_DEBOUNCE_MS = 250;
const MAX_RECORD_PAGES = 50;

/** Where the app is shown: `route`, the `path` below it, `documentId`, `data`, `user`, `preview`. */
export const context = {};

const views = new Map();
const calls = new Map();
const changeListeners = new Set();

let port;
let nextCallId = 0;
let changeTimer;
let renderQueued = false;
let rendering = false;
let shown = false;
let sentForm = null;

function call(method, ...args) {
  return new Promise((resolve, reject) => {
    const id = ++nextCallId;
    calls.set(id, { resolve, reject });
    try {
      port.postMessage({ type: "call", id, method, args });
    } catch (error) {
      calls.delete(id);
      reject(error);
    }
  });
}

function applyTheme(theme) {
  for (const [name, value] of Object.entries(theme)) {
    document.documentElement.style.setProperty(name, value);
  }
}

function errorBox(tone, message) {
  document.getElementById("app-error")?.remove();
  const box = document.createElement("v-notice");
  box.id = "app-error";
  box.setAttribute("role", "alert");
  box.setAttribute("tone", tone);
  box.textContent = message;
  return box;
}

/** Shown where the user is looking: in the form just sent, or else as a toast above the page. */
function showError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const refused = error?.refusedInPreview;
  const app = document.getElementById("app");
  if (!shown || app.querySelector("v-spinner")) {
    const box = errorBox("danger", message);
    box.setAttribute("heading", "This app could not load");
    app.hidden = true;
    document.getElementById("app-loading")?.remove();
    document.body.append(box);
  } else if (sentForm?.checkVisibility()) {
    const box = errorBox(refused ? "info" : "danger", message);
    sentForm.append(box);
    box.scrollIntoView({ block: "nearest" });
  } else {
    toast(message, refused ? "info" : "error");
  }
}

/** A form counts as just sent until the user does something else; its message goes with an edit. */
function followForms() {
  const forget = () => {
    sentForm = null;
  };
  addEventListener("pointerdown", forget, true);
  addEventListener("keydown", forget, true);
  for (const type of ["submit", "input", "reset", "close"]) {
    addEventListener(
      type,
      () => document.querySelector("form > #app-error")?.remove(),
      true,
    );
  }
  addEventListener(
    "submit",
    (event) => {
      sentForm = event.target;
    },
    true,
  );
}

function receive({ data: message }) {
  if (message.type === "result") {
    const { resolve, reject } = calls.get(message.id);
    calls.delete(message.id);
    if ("error" in message) {
      const { error, refusedInPreview } = message;
      reject(Object.assign(new Error(error), { refusedInPreview }));
    } else resolve(message.result);
  } else if (message.type === "theme") {
    applyTheme(message.theme);
  } else if (message.type === "document") {
    if (message.documentId === context.documentId) return;
    context.documentId = message.documentId;
    // Until the entry module has registered the view, the first render is still to come.
    if (views.has(context.route)) update();
    for (const listener of changeListeners) listener();
  } else if (message.type === "change") {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      for (const listener of changeListeners) listener();
    }, CHANGE_DEBOUNCE_MS);
  }
}

/** Registers what a route of the manifest shows. `template` returns an `html` template. */
export function view(route, template) {
  views.set(route, template);
}

/** Renders the current view again, once, after the running code is done. */
export function update() {
  if (rendering) {
    throw new Error(
      "State changed while a view was rendering; change it in an event or a load",
    );
  }
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    rendering = true;
    try {
      const app = document.getElementById("app");
      render(views.get(context.route)(), app);
      shown = true;
      document.getElementById("app-loading")?.remove();
      app.hidden = false;
      document.querySelector("body > #app-error")?.remove();
    } finally {
      rendering = false;
    }
  });
}

/** An object that renders the view again when one of its own keys is assigned. */
export function state(initial) {
  return new Proxy(initial, {
    set(target, key, value) {
      target[key] = value;
      update();
      return true;
    },
  });
}

/** Calls `listener` when documents of the space changed, or `context.documentId` did. */
export function onChange(listener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export const documents = {
  list: (query = {}) => call("documents.list", query),
  get: (id) => call("documents.get", id),
  search: (query) => call("documents.search", query),
  create: (document) => call("documents.create", { properties: {}, ...document }),
  update: (id, properties) => call("documents.update", id, properties),
  archive: (id) => call("documents.archive", id),
};

const apiNamespaces = new Map();

function apiNamespace(namespace) {
  let methods = apiNamespaces.get(namespace);
  if (!methods) {
    methods = new Proxy(
      {},
      {
        get(_target, method) {
          if (typeof method !== "string" || method === "then") return undefined;
          return (...args) => call("api", namespace, method, args);
        },
      },
    );
    apiNamespaces.set(namespace, methods);
  }
  return methods;
}

/** The page's API client, reaching the space as the user looking at the app. */
export const api = new Proxy(
  {},
  {
    get(_target, namespace) {
      if (typeof namespace !== "string" || namespace === "then") return undefined;
      return apiNamespace(namespace);
    },
  },
);

/** Every row of a database document. A row's cells are in its `properties`, as text. */
export async function records(databaseId) {
  const rows = [];
  let cursor;
  for (let page = 0; page < MAX_RECORD_PAGES; page++) {
    const result = await documents.list({ parentId: databaseId, limit: 100, cursor });
    rows.push(...result.documents);
    if (!result.nextCursor) return rows;
    cursor = result.nextCursor;
  }
  throw new Error(`Database ${databaseId} is too large to load; use documents.search`);
}

/** Runs one of the app's own jobs and returns its outputs. */
export function runJob(jobId, inputs = {}) {
  return call("jobs.run", jobId, inputs);
}

/** An object URL for a file uploaded to the space, for `<img src>`. */
export async function fileUrl(url) {
  return URL.createObjectURL(await call("files.read", url));
}

export const openDocument = (id) => call("open.document", id);
export const openApp = (path) => call("open.app", path);
export const openUrl = (url) => call("open.url", url);

export function toast(message, type = "info") {
  return call("toast", message, type);
}

/** Called once by the page; apps do not call it. */
export async function start(framePort, init) {
  port = framePort;
  port.onmessage = receive;
  Object.assign(context, init.context);
  document.title = init.title;
  addEventListener("error", (event) => showError(event.error ?? event.message));
  addEventListener("unhandledrejection", (event) => showError(event.reason));

  applyTheme(init.theme);
  document.fonts.add(new FontFace("Inter Variable", init.font, { weight: "100 900" }));
  for (const styles of init.styles) {
    const element = document.createElement("style");
    element.textContent = styles;
    document.head.append(element);
  }
  document.documentElement.classList.toggle("fill", context.fill);

  // A frame without navigation: links open through the page.
  addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link || event.defaultPrevented) return;
    event.preventDefault();
    openUrl(link.href);
  });
  addEventListener("submit", (event) => event.preventDefault());
  followForms();

  await import(init.entry);
  if (!views.has(context.route)) {
    throw new Error(`The app registers no view for the route "${context.route}"`);
  }
  update();

  if (!context.fill) {
    new ResizeObserver(() => {
      const height = Math.ceil(document.body.getBoundingClientRect().height);
      port.postMessage({ type: "height", height });
    }).observe(document.body);
  }
}
