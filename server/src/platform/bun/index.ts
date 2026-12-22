import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publishAuthorizationChange } from "#acl/events.ts";
import { gitRoutes } from "#api/gitRoutes.ts";
import {
  invoke,
  setCoreChangeHandler,
  setCoreEmbedder,
} from "#core/client.ts";
import { createPlatformState } from "#db/client/db.ts";
import { setLocalExtensionProvider } from "#extensions/store.ts";
import { createCoreBlobStore, createCoreJobCacheStore } from "#files/coreBlobStore.ts";
import { deleteCachedTransforms } from "#files/imageTransform.ts";
import type { BlobStore } from "#files/storage.ts";
import { getLocalExtension, getLocalExtensionPackage } from "#jobs/localJobs.ts";
import { appLogger } from "#observability/logger.ts";
import { trackEmbedding } from "#observability/metrics.ts";
import type { LocalJobFile, Platform } from "#platform/platform.ts";
import { changeToEvents, type SpaceChange } from "#realtime/changes.ts";
import { sendSyncEvent, setAuthorizationChangeHandler } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { EMBEDDING_MODEL } from "#search/model.ts";
import { warmSpeechVoices } from "#speech/piper.ts";
import { createTranscriber } from "#transcribe/engine.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import { createDatabase, getAuthDatabaseUrl } from "./database.ts";
import { createBunFetch } from "./fetch.ts";
import { createBoaJobVm, JOB_EXEC_ALLOWLIST } from "./jobVm.ts";
import { smtpMailer } from "./mailer.ts";
import { getNativeEmbedding, getNativeImage } from "./native.ts";
import { nativePdfReader } from "./pdf.ts";
import { poolDocSerializer } from "./serializationPool.ts";
import { createLibsqlSpaceDatabase } from "./spaceDatabase.ts";
import { createTimerSpaceHost } from "./spaceHost.ts";

function localJobFiles(): LocalJobFile[] {
  const directory = join(process.cwd(), "jobs");
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".mjs"));
  } catch {
    return [];
  }
  return names.map((name) => ({ name, data: readFileSync(join(directory, name)) }));
}

export function createBunPlatform(): Platform {
  const blobStore: BlobStore = createCoreBlobStore("blobs");
  const transformCache: BlobStore = createCoreBlobStore("transforms");

  const platform: Platform = {
    globalDatabase: { open: () => createDatabase(getAuthDatabaseUrl()) },
    spaceDatabase: createLibsqlSpaceDatabase(() => platform),
    blobStore,
    transformCache,
    jobCache: createCoreJobCacheStore(),

    imageTransformer: {
      async transform(input, options) {
        assertOutsideTransaction("platform.imageTransformer.transform");
        const native = await getNativeImage();
        return native && Buffer.from(native.transform(input, options));
      },
      async metadata(input) {
        assertOutsideTransaction("platform.imageTransformer.metadata");
        const native = await getNativeImage();
        if (!native) throw new Error("image.metadata: the image addon is unavailable");
        return native.metadata(input);
      },
    },

    pdf: nativePdfReader,

    embedder: {
      model: EMBEDDING_MODEL,
      async embed(texts) {
        assertOutsideTransaction("platform.embedder.embed");
        if (texts.length === 0) return [];
        return trackEmbedding(texts.length, async () =>
          (await getNativeEmbedding()).embed(texts),
        );
      },
    },

    transcriber: createTranscriber(),

    jobVm: createBoaJobVm({ execAllowlist: JOB_EXEC_ALLOWLIST }),
    docSerializer: poolDocSerializer,

    passwordHasher: {
      hash: (password) => Bun.password.hash(password),
      verify: (password, hash) => Bun.password.verify(password, hash),
    },

    mailer: smtpMailer,

    spaceHost: createTimerSpaceHost(() => platform),

    fetch: createBunFetch(),

    git: { routes: gitRoutes },

    localJobFiles,
    state: createPlatformState(),
  };

  void warmSpeechVoices();

  setCoreEmbedder(platform.embedder);
  setLocalExtensionProvider({
    getExtension: getLocalExtension,
    getPackage: getLocalExtensionPackage,
  });
  setAuthorizationChangeHandler(publishAuthorizationChange);

  setCoreChangeHandler(({ spaceId, changes }) => {
    for (const raw of changes) {
      const change = raw as
        | SpaceChange
        | { kind: "wake" }
        | { kind: "searchRefresh"; documentId: string }
        | { kind: "fileDeleted"; path: string }
        | { kind: "reloaded" }
        | {
            kind: "document";
            documentId: string;
            action: "created" | "updated" | "deleted";
            content: boolean;
          }
        | {
            kind: "series";
            name: string;
            documentId: string | null;
            latestTs: number;
            count: number;
            points: unknown[];
          };
      switch (change.kind) {
        case "wake":
          platform.spaceHost.at(spaceId, new Date());
          break;
        case "searchRefresh":
          void invoke(spaceId, "search.updateDocumentEmbedding", {
            id: change.documentId,
          }).catch(() => undefined);
          break;
        case "fileDeleted":
          void deleteCachedTransforms(transformCache, spaceId, change.path).catch(
            (error: unknown) => {
              appLogger.error("Failed to delete cached transforms", {
                spaceId,
                path: change.path,
                error,
              });
            },
          );
          break;
        case "series": {
          const data = {
            kind: "series",
            name: change.name,
            documentId: change.documentId,
            latestTs: change.latestTs,
            count: change.count,
          };
          sendSyncEvent(
            spaceId,
            { topic: realtimeTopics.series(change.name), data },
            { topic: realtimeTopics.spaceEvents, data },
          );
          break;
        }
        case "document":
        case "reloaded":
          break;
        default:
          sendSyncEvent(spaceId, ...changeToEvents(change));
      }
    }
  });

  return platform;
}
