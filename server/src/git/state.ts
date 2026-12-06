import type { BlobStore } from "#files/storage.ts";

const LOG_ENTRIES = 50;

export interface RefUpdate {
  name: string;
  from: string | null;
  to: string | null;
}

export interface LogEntry {
  seq: number;
  at: string;
  packs: string[];
  refUpdates: RefUpdate[];
}

export interface RepoState {
  version: 1;
  documentId: string;
  defaultBranch: string;
  createdAt: string;
  refs: Record<string, string>;
  packs: string[];
  seq: number;
  log: LogEntry[];
}

export interface LoadedState {
  state: RepoState;
  etag: string;
}

export function repoPrefix(documentId: string): string {
  return `git/${documentId}`;
}

export function statePath(documentId: string): string {
  return `${repoPrefix(documentId)}/state.json`;
}

export function packPath(documentId: string, name: string, extension: string): string {
  return `${repoPrefix(documentId)}/pack/${name}.${extension}`;
}

export async function readState(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
): Promise<LoadedState | null> {
  const key = statePath(documentId);
  const info = await storage.stat(spaceId, key);
  if (!info) return null;

  const body = await storage.read(spaceId, key);
  if (!body) return null;

  try {
    return { state: JSON.parse(body.toString()) as RepoState, etag: info.etag };
  } catch {
    return null;
  }
}

function serialize(state: RepoState): Buffer {
  return Buffer.from(JSON.stringify(state, null, 2));
}

export async function ensureState(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
): Promise<LoadedState | null> {
  const existing = await readState(storage, spaceId, documentId);
  if (existing) return existing;

  const state: RepoState = {
    version: 1,
    documentId,
    defaultBranch,
    createdAt: new Date().toISOString(),
    refs: {},
    packs: [],
    seq: 0,
    log: [],
  };
  const written = await storage.putConditional(
    spaceId,
    statePath(documentId),
    serialize(state),
    { ifNoneMatch: true },
    "application/json",
  );
  if (written.ok) return { state, etag: written.etag };
  return readState(storage, spaceId, documentId);
}

export async function commitState(
  storage: BlobStore,
  spaceId: string,
  state: RepoState,
  etag: string,
): Promise<string | null> {
  const written = await storage.putConditional(
    spaceId,
    statePath(state.documentId),
    serialize(state),
    { ifMatch: etag },
    "application/json",
  );
  return written.ok ? written.etag : null;
}

export function applyEntry(
  state: RepoState,
  packs: string[],
  refUpdates: RefUpdate[],
): RepoState {
  const refs = { ...state.refs };
  for (const update of refUpdates) {
    if (update.to === null) delete refs[update.name];
    else refs[update.name] = update.to;
  }

  const seq = state.seq + 1;
  const entry: LogEntry = { seq, at: new Date().toISOString(), packs, refUpdates };
  return {
    ...state,
    refs,
    packs: [...state.packs, ...packs],
    seq,
    log: [...state.log, entry].slice(-LOG_ENTRIES),
  };
}

export function conflictsWith(state: RepoState, updates: RefUpdate[]): boolean {
  return updates.some((update) => (state.refs[update.name] ?? null) !== update.from);
}
