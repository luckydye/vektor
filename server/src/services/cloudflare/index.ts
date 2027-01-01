import { env } from "cloudflare:workers";
import { createIdentity } from "@vektorapp/identity";
import { drizzle } from "drizzle-orm/d1";
import { publishAuthorizationChange } from "#acl/events.ts";
import type { FetchApi } from "#agent/toolkit/config.ts";
import { isNoAuthMode } from "#config";
import { connectCore } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import { setAuthorizationChangeHandler } from "#realtime/events.ts";
import { resolveSpaceLimits } from "#quota/resolver.ts";
import { poolDocSerializer } from "#services/bun/serializationPool.ts";
import { deliverChanges } from "#services/coreChanges.ts";
import { identityProvider } from "#services/identityProvider.ts";
import type { Services } from "#services/services.ts";
import { TranscriberUnavailableError } from "#transcribe/types.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import { startObjectAgent } from "./agent.ts";
import { currentCore } from "./core.ts";
import { workerFetch } from "./fetch.ts";
import { objectImageTransformer } from "./images.ts";
import { objectJobs } from "./jobs.ts";
import { objectMailer } from "./mailer.ts";
import { wasmModuleParser } from "./moduleParser.ts";
import { wasmPdfReader } from "./pdf.ts";
import { QueryCache } from "./queryCache.ts";
import { createObjectSpaceDatabase } from "./spaceDatabase.ts";
import { fetchWorkersAI } from "./workersAI.ts";

export function createCloudflareServices(fetchApi: FetchApi): Services {
  if (isNoAuthMode()) {
    throw new Error("VEKTOR_NO_AUTH=1 cannot be used on Cloudflare Workers");
  }
  const authDb = drizzle(env.DB, { cache: new QueryCache() });

  const services: Services = {
    authDb,
    spaceDatabase: createObjectSpaceDatabase(authDb),
    identity: createIdentity(identityProvider(), {
      db: () => authDb,
      logger: appLogger,
      // Nobody knows which spaces the user has open; each checks its connections again as things happen in it.
      onGroupsChanged: () => {},
    }),
    imageTransformer: objectImageTransformer,
    pdf: wasmPdfReader,
    transcriber: {
      model: "none",
      available: false,
      async transcribe() {
        throw new TranscriberUnavailableError();
      },
    },
    jobs: objectJobs,
    docSerializer: poolDocSerializer,
    moduleParser: wasmModuleParser,
    mailer: objectMailer,
    spaceHost: {
      at(spaceId, time) {
        const core = currentCore();
        if (core.spaceId !== spaceId) {
          throw new Error(`Space ${spaceId} can only be woken from its own object`);
        }
        core.wakeAt(time);
      },
    },
    startAgent: (events) => startObjectAgent(services, events),
    fetchApi,
    fetch: (...request) => {
      assertOutsideTransaction("services.fetch");
      return workerFetch(...request);
    },
    fetchWorkersAI,
    git: null,
  };

  setAuthorizationChangeHandler(publishAuthorizationChange);
  connectCore({
    locateSpace: (spaceId) => services.spaceDatabase.locate(spaceId),
    onChanges: (event) => deliverChanges(services, event),
    resolveSpaceLimits: (spaceId) => resolveSpaceLimits(services, spaceId),
  });
  return services;
}
