import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createIdentity } from "@vektorapp/identity";
import { publishAuthorizationChange } from "#acl/events.ts";
import { gitRoutes } from "#api/gitRoutes.ts";
import { config, isNoAuthMode, LOCAL_SESSION, LOCAL_USER, trustedOrigins } from "#config";
import { type CoreHost, connectCore, invoke } from "#core/client.ts";
import { createPlatformState, getAuthDb } from "#db/client/db.ts";
import { setLocalExtensionProvider } from "#extensions/store.ts";
import { createCoreBlobStore, createCoreJobCacheStore } from "#files/coreBlobStore.ts";
import { deleteCachedTransforms } from "#files/imageTransform.ts";
import type { BlobStore } from "#files/storage.ts";
import { getLocalExtension, getLocalExtensionPackage } from "#jobs/localJobs.ts";
import { appLogger } from "#observability/logger.ts";
import type { LocalJobFile, Platform } from "#platform/platform.ts";
import { changeToEvents, type SpaceChange } from "#realtime/changes.ts";
import { sendSyncEvent, setAuthorizationChangeHandler } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { warmSpeechVoices } from "#speech/piper.ts";
import { createTranscriber } from "#transcribe/engine.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import { createDatabase, getAuthDatabaseUrl } from "./database.ts";
import { createBunFetch } from "./fetch.ts";
import { createJobEngine } from "./jobEngine.ts";
import { smtpMailer } from "./mailer.ts";
import { getNativeImage } from "./native.ts";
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
    identity: createIdentity({
      db: () => getAuthDb(platform),
      config: {
        ...config(),
        ...(import.meta.env.DEV ? { EMAIL_AUTH: "1" } : {}),
        trustedOrigins: trustedOrigins(),
      },
      everyoneIs: isNoAuthMode()
        ? { user: LOCAL_USER, session: LOCAL_SESSION }
        : undefined,
      logger: appLogger,
      onGroupsChanged: (userId) => publishAuthorizationChange({ userId }),
    }),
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

    transcriber: createTranscriber(),

    jobs: createJobEngine({ maxConcurrentJobs: 5 }),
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

  setLocalExtensionProvider({
    getExtension: getLocalExtension,
    getPackage: getLocalExtensionPackage,
  });
  setAuthorizationChangeHandler(publishAuthorizationChange);

  const deliverChanges: CoreHost["onChanges"] = ({ spaceId, changes }) => {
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
          }).catch((error: unknown) => {
            appLogger.error("Indexing a document for search failed", {
              spaceId,
              documentId: change.documentId,
              error,
            });
          });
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
  };

  connectCore({
    locateSpace: (spaceId) => platform.spaceDatabase.locate(spaceId),
    onChanges: deliverChanges,
  });

  return platform;
}
