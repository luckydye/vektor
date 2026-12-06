import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BlobStore } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import { gitRefsUpdatedKind } from "#realtime/changes.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { localPackNames, markCache } from "./cache.ts";
import { git } from "./run.ts";
import {
  applyEntry,
  commitState,
  conflictsWith,
  type LoadedState,
  packPath,
  type RefUpdate,
  type RepoState,
  readState,
  repoPrefix,
} from "./state.ts";

const REPACK_THRESHOLD = 12;

const SUPERSEDED_GRACE_MS = 60_000;

const COMMIT_ATTEMPTS = 5;

export async function readRefs(dir: string): Promise<Record<string, string>> {
  const output = await git(dir, ["for-each-ref", "--format=%(objectname) %(refname)"]);
  const refs: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const [oid, name] = line.split(" ");
    if (oid && name) refs[name] = oid;
  }
  return refs;
}

export function diffRefs(
  before: Record<string, string>,
  after: Record<string, string>,
): RefUpdate[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const updates: RefUpdate[] = [];
  for (const name of names) {
    const from = before[name] ?? null;
    const to = after[name] ?? null;
    if (from !== to) updates.push({ name, from, to });
  }
  return updates;
}

async function uploadPacks(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  dir: string,
  names: string[],
): Promise<void> {
  for (const name of names) {
    for (const extension of ["pack", "idx"]) {
      const body = await readFile(join(dir, "objects", "pack", `${name}.${extension}`));
      await storage.put(spaceId, packPath(documentId, name, extension), body);
    }
  }
}

async function commit(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  loaded: LoadedState,
  packs: string[],
  refUpdates: RefUpdate[],
): Promise<{ etag: string; state: RepoState } | { conflict: true }> {
  let current = loaded;
  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
    if (conflictsWith(current.state, refUpdates)) return { conflict: true };

    const next = applyEntry(current.state, packs, refUpdates);
    const etag = await commitState(storage, spaceId, next, current.etag);
    if (etag) return { etag, state: next };

    const reread = await readState(storage, spaceId, documentId);
    if (!reread) return { conflict: true };
    current = reread;
  }
  return { conflict: true };
}

async function repack(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  dir: string,
  loaded: LoadedState,
): Promise<LoadedState> {
  if (loaded.state.packs.length <= REPACK_THRESHOLD) return loaded;

  await git(dir, ["repack", "-a", "-d", "-q"]);
  const names = await localPackNames(dir);
  const added = names.filter((name) => !loaded.state.packs.includes(name));
  await uploadPacks(storage, spaceId, documentId, dir, added);

  const superseded = loaded.state.packs.filter((name) => !names.includes(name));
  const next: RepoState = { ...loaded.state, packs: names };
  const etag = await commitState(storage, spaceId, next, loaded.etag);
  if (!etag) {
    appLogger.info("Repack lost the race, leaving packs consolidated locally", {
      documentId,
    });
    return loaded;
  }

  setTimeout(() => {
    for (const name of superseded) {
      for (const extension of ["pack", "idx"]) {
        void storage.delete(spaceId, packPath(documentId, name, extension));
      }
    }
  }, SUPERSEDED_GRACE_MS).unref?.();

  await markCache(dir, etag);
  return { state: next, etag };
}

export interface PublishResult {
  published: boolean;
  refUpdates: RefUpdate[];
}

export async function publishPush(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  dir: string,
  loaded: LoadedState,
  before: Record<string, string>,
): Promise<PublishResult> {
  const after = await readRefs(dir);
  const refUpdates = diffRefs(before, after);
  if (refUpdates.length === 0) return { published: true, refUpdates };

  const packs = (await localPackNames(dir)).filter(
    (name) => !loaded.state.packs.includes(name),
  );
  await uploadPacks(storage, spaceId, documentId, dir, packs);

  const result = await commit(storage, spaceId, documentId, loaded, packs, refUpdates);
  if ("conflict" in result) return { published: false, refUpdates };

  await markCache(dir, result.etag);
  sendSyncEvent(spaceId, {
    topic: realtimeTopics.document(documentId),
    data: { kind: gitRefsUpdatedKind, refs: refUpdates },
  });
  await repack(storage, spaceId, documentId, dir, {
    state: result.state,
    etag: result.etag,
  });
  return { published: true, refUpdates };
}

export async function sweepOrphanedPacks(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
): Promise<number> {
  const loaded = await readState(storage, spaceId, documentId);
  if (!loaded) return 0;

  const live = new Set(loaded.state.packs);
  const cutoff = Date.now() - SUPERSEDED_GRACE_MS;
  let removed = 0;

  const { files } = await storage.list(spaceId, {
    prefix: `${repoPrefix(documentId)}/pack/`,
  });
  for (const file of files) {
    const name = file.key
      .split("/")
      .pop()
      ?.replace(/\.(pack|idx)$/, "");
    if (!name || live.has(name)) continue;
    if (file.updatedAt.getTime() > cutoff) continue;
    await storage.delete(spaceId, file.key);
    removed++;
  }
  return removed;
}
