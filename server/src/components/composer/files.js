import { escapeHtml, formatBytes, splitFileName } from './util.js';
import { icon } from './icons.js';

function pillIcon(attachment) {
  if (attachment.status === 'uploading') {
    return '<span class="file-pill-spinner"></span>';
  }
  if (attachment.status === 'error') {
    return icon('alert', 'file-pill-alert');
  }
  if (attachment.type?.startsWith('image/') && attachment.preview) {
    return `<img class="file-pill-thumb" src="${escapeHtml(attachment.preview)}" alt="" />`;
  }
  return icon('file');
}

export function updateFilePill(pill, attachment) {
  pill.dataset.status = attachment.status;
  pill.dataset.label = attachment.name;
  pill.title = `${attachment.name} · ${formatBytes(attachment.size)}`;
  const slot = pill.querySelector('.file-pill-icon');
  if (slot) slot.innerHTML = pillIcon(attachment);
  const name = pill.querySelector('.file-pill-name');
  if (name) {
    const { head, tail } = splitFileName(attachment.name);
    const headSpan = name.querySelector('.file-name-head');
    const tailSpan = name.querySelector('.file-name-tail');
    if (headSpan && tailSpan) {
      headSpan.textContent = head;
      tailSpan.textContent = tail;
    } else {
      name.textContent = attachment.name;
    }
  }
}

export function createFilePill(attachment) {
  const pill = document.createElement('span');
  pill.className = 'file-pill';
  pill.contentEditable = 'false';
  pill.draggable = false;
  pill.dataset.fileId = attachment.id;
  pill.dataset.label = attachment.name;
  pill.setAttribute('aria-label', `Attached file: ${attachment.name}`);
  const { head, tail } = splitFileName(attachment.name);
  pill.innerHTML = `
    <span class="file-pill-icon"></span>
    <span class="file-pill-name"><span class="file-name-head">${escapeHtml(head)}</span><span class="file-name-tail">${escapeHtml(tail)}</span></span>
  `;
  updateFilePill(pill, attachment);
  return pill;
}

export function createFilePillPlaceholder(id, name) {
  return createFilePill({
    id,
    name: name || 'Attachment',
    size: 0,
    type: '',
    status: 'complete',
    preview: null,
  });
}
