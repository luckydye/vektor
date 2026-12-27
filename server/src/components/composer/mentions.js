import { icon } from "./icons.js";
import { escapeHtml, formatBytes, initialsOf, safeColor, splitFileName } from "./util.js";

const iconForDoc = () => icon("file", "mm-doc-icon");

export function createMentionPill({ kind, id, label, color, initials }) {
  const pill = document.createElement("span");
  pill.className = `mention-pill ${kind}`;
  pill.contentEditable = "false";
  pill.dataset.mentionId = id;
  pill.dataset.kind = kind;
  pill.dataset.label = label;

  if (kind === "doc") {
    pill.innerHTML = `${icon("file", "pill-icon")}<span>${escapeHtml(label)}</span>`;
    return pill;
  }

  const tint = safeColor(color);
  const initialsText = initials ?? initialsOf(label);
  pill.dataset.color = tint;
  pill.dataset.initials = initialsText;
  pill.innerHTML = `<span class="pill-avatar" style="--pill-tint:${tint}">${escapeHtml(initialsText)}</span><span>@${escapeHtml(label)}</span>`;
  return pill;
}

export class MentionMenu {
  constructor({ element, wrap, onPick }) {
    this.element = element;
    this.wrap = wrap;
    this.onPick = onPick;
    this.sources = { people: [], documents: [] };
    this.items = [];
    this.selected = 0;
    this.mode = "channel";
    this.opened = false;

    this.element.addEventListener("mousedown", (event) => event.preventDefault());
    this.element.addEventListener("click", (event) => {
      const row = event.target.closest("[data-index]");
      if (!row) return;
      this.pick(Number(row.dataset.index));
    });
    this.element.addEventListener("mousemove", (event) => {
      const row = event.target.closest("[data-index]");
      if (!row) return;
      this.selected = Number(row.dataset.index);
      this.applySelection();
    });
  }

  get isOpen() {
    return this.opened;
  }

  open(query, anchorRect, mode) {
    this.mode = mode;
    this.query = query;
    this.anchorRect = anchorRect;
    this.buildItems();
    this.selected = 0;
    this.opened = true;
    this.element.hidden = false;
    this.render();
    this.position(anchorRect);
  }

  close() {
    this.opened = false;
    this.element.hidden = true;
  }

  buildItems() {
    const query = this.query.toLowerCase();
    const files = (this.sources.files ?? [])
      .filter((file) => `${file.name} ${file.type ?? ""}`.toLowerCase().includes(query))
      .map((file) => {
        const ext = file.name.includes(".")
          ? file.name.split(".").pop().toUpperCase()
          : "FILE";
        return {
          kind: "file",
          id: file.id,
          name: file.name,
          meta: `${formatBytes(file.size)} · ${ext}`,
          group: "Files",
        };
      });

    const people = (this.sources.people ?? [])
      .filter((person) =>
        `${person.name} ${person.handle ?? ""} ${person.meta ?? ""}`
          .toLowerCase()
          .includes(query),
      )
      .map((person) => ({
        kind: "person",
        id: person.id,
        name: person.name,
        meta: person.meta ?? person.role ?? "",
        color: safeColor(person.color),
        initials: person.initials ?? initialsOf(person.name),
        group: person.kind === "group" ? "Groups" : "People",
      }));

    const documents = (this.sources.documents ?? [])
      .filter((doc) =>
        `${doc.title} ${doc.type ?? ""} ${doc.meta ?? ""}`.toLowerCase().includes(query),
      )
      .map((doc) => ({
        kind: "doc",
        id: doc.id,
        title: doc.title,
        meta: [doc.type, doc.meta].filter(Boolean).join(" · "),
        color: safeColor(doc.color),
        group: "Documents",
      }));

    this.items = [...files, ...people, ...documents];
  }

  render() {
    if (!this.items.length) {
      this.element.innerHTML =
        '<div class="mm-empty">No files, people or documents match</div>';
      return;
    }

    const groups = [];
    for (const item of this.items) {
      const group = groups.find((entry) => entry.name === item.group);
      if (group) group.items.push(item);
      else groups.push({ name: item.group, items: [item] });
    }

    let index = 0;
    const body = groups
      .map((group) => {
        const rows = group.items
          .map((item) => {
            const current = index;
            index += 1;
            if (item.kind === "file") {
              const { head, tail } = splitFileName(item.name);
              return `
                <div class="mm-item${current === this.selected ? " is-selected" : ""}" data-index="${current}" role="option">
                  <span class="mm-doc" style="--mm-tint:#94a3b8">${iconForDoc()}</span>
                  <span class="mm-copy">
                    <span class="mm-name mm-file-name"><span class="file-name-head">${escapeHtml(head)}</span><span class="file-name-tail">${escapeHtml(tail)}</span></span>
                    <span class="mm-meta">${escapeHtml(item.meta)}</span>
                  </span>
                </div>`;
            }
            if (item.kind === "person") {
              return `
                <div class="mm-item${current === this.selected ? " is-selected" : ""}" data-index="${current}" role="option">
                  <span class="mm-avatar" style="--mm-tint:${item.color}">${escapeHtml(item.initials)}</span>
                  <span class="mm-copy">
                    <span class="mm-name">${escapeHtml(item.name)}</span>
                    <span class="mm-meta">${escapeHtml(item.meta)}</span>
                  </span>
                </div>`;
            }
            return `
              <div class="mm-item${current === this.selected ? " is-selected" : ""}" data-index="${current}" role="option">
                <span class="mm-doc" style="--mm-tint:${item.color}">${iconForDoc()}</span>
                <span class="mm-copy">
                  <span class="mm-name">${escapeHtml(item.title)}</span>
                  <span class="mm-meta">${escapeHtml(item.meta)}</span>
                </span>
              </div>`;
          })
          .join("");
        return `<div class="mm-group"><div class="mm-label">${escapeHtml(group.name)}</div>${rows}</div>`;
      })
      .join("");

    this.element.innerHTML = body;
  }

  position(anchorRect) {
    if (!anchorRect) return;
    const wrapRect = this.wrap.getBoundingClientRect();
    const width = Math.min(340, wrapRect.width - 16);
    this.element.style.width = `${width}px`;
    const menuRect = this.element.getBoundingClientRect();
    const height = menuRect.height;

    const left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - width - 8));
    const spaceAbove = anchorRect.top - 8;
    const spaceBelow = window.innerHeight - anchorRect.bottom - 8;
    const openUp = spaceAbove >= height + 10 || spaceAbove >= spaceBelow;

    let top = openUp ? anchorRect.top - height - 10 : anchorRect.bottom + 10;
    top = Math.max(8, Math.min(top, window.innerHeight - height - 8));

    this.element.style.left = `${left - wrapRect.left}px`;
    this.element.style.top = `${top - wrapRect.top}px`;
    this.element.dataset.flipped = String(!openUp);
  }

  applySelection() {
    for (const row of this.element.querySelectorAll("[data-index]")) {
      row.classList.toggle("is-selected", Number(row.dataset.index) === this.selected);
    }
    this.element.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }

  move(delta) {
    if (!this.items.length) return;
    this.selected = (this.selected + delta + this.items.length) % this.items.length;
    this.applySelection();
  }

  pick(index = this.selected) {
    const item = this.items[index];
    if (!item) return;
    this.close();
    this.onPick(item);
  }

  handleKey(event) {
    if (!this.opened) return false;
    if (event.key === "ArrowDown") {
      this.move(1);
      return true;
    }
    if (event.key === "ArrowUp") {
      this.move(-1);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      this.pick();
      return true;
    }
    if (event.key === "Escape") {
      this.close();
      return true;
    }
    return false;
  }
}
