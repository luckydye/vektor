import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createIdentity } from "@vektorapp/identity";
import { publishAuthorizationChange } from "#acl/events.ts";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { gitRoutes } from "#api/gitRoutes.ts";
import { connectCore } from "#core/client.ts";
import { setLocalExtensionProvider } from "#extensions/store.ts";
import { localJobsExtension } from "#jobs/localJobs.ts";
import { appLogger } from "#observability/logger.ts";
import { resolveSpaceLimits } from "#quota/resolver.ts";
import { setAuthorizationChangeHandler } from "#realtime/events.ts";
import { deliverChanges } from "#services/coreChanges.ts";
import { identityProvider } from "#services/identityProvider.ts";
import type { Services } from "#services/services.ts";
import { warmSpeechVoices } from "#speech/piper.ts";
import { createTranscriber } from "#transcribe/engine.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import { startAgentWorker } from "./agentProcess.ts";
import { createDatabase, getAuthDatabaseUrl } from "./database.ts";
import { createBunFetch } from "./fetch.ts";
import { createNativeJobEngine } from "./jobEngine.ts";
import { smtpMailer } from "./mailer.ts";
import { getNativeExec, getNativeImage } from "./native.ts";
import { nativePdfReader } from "./pdf.ts";
import { poolDocSerializer } from "./serializationPool.ts";
import { createLibsqlSpaceDatabase } from "./spaceDatabase.ts";
import { createTimerSpaceHost } from "./spaceHost.ts";

function localJobFiles() {
  const directory = join(process.cwd(), "jobs");
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".mjs"));
  } catch {
    return [];
  }
  return names.map((name) => ({ name, data: readFileSync(join(directory, name)) }));
}

export function createBunServices(): Services {
  const authDb = createDatabase(getAuthDatabaseUrl());

  const services: Services = {
    authDb,
    spaceDatabase: createLibsqlSpaceDatabase(authDb),
    identity: createIdentity(identityProvider(), {
      db: () => authDb,
      logger: appLogger,
      onGroupsChanged: (userId) => publishAuthorizationChange({ userId }),
    }),

    imageTransformer: {
      async transform(input, options) {
        assertOutsideTransaction("services.imageTransformer.transform");
        const native = await getNativeImage();
        return native && Buffer.from(native.transform(input, options));
      },
      async metadata(input) {
        assertOutsideTransaction("services.imageTransformer.metadata");
        const native = await getNativeImage();
        if (!native) throw new Error("image.metadata: the image addon is unavailable");
        return native.metadata(input);
      },
    },

    pdf: nativePdfReader,

    transcriber: createTranscriber(),

    jobs: createNativeJobEngine(5),
    docSerializer: poolDocSerializer,

    moduleParser: {
      async parse(source) {
        const native = await getNativeExec();
        try {
          return native.parseJsModule(source);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return { error: error.message };
        }
      },
    },

    mailer: smtpMailer,

    spaceHost: createTimerSpaceHost(() => services),

    startAgent: startAgentWorker,

    fetch: createBunFetch(),
    fetchWorkersAI: null,
    fetchApi: fetchApiByUrl,

    git: { routes: gitRoutes },
  };

  void warmSpeechVoices();

  setLocalExtensionProvider(localJobsExtension(localJobFiles));
  setAuthorizationChangeHandler(publishAuthorizationChange);

  connectCore({
    locateSpace: (spaceId) => services.spaceDatabase.locate(spaceId),
    onChanges: (event) => deliverChanges(services, event),
    resolveSpaceLimits: (spaceId) => resolveSpaceLimits(services, spaceId),
  });

  return services;
}
