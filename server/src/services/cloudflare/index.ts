import { env } from "cloudflare:workers";
import { createIdentity } from "@vektorapp/identity";
import { drizzle } from "drizzle-orm/d1";
import { publishAuthorizationChange } from "#acl/events.ts";
import type { FetchApi } from "#agent/toolkit/config.ts";
import { connectCore } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import { setAuthorizationChangeHandler } from "#realtime/events.ts";
import { poolDocSerializer } from "#services/bun/serializationPool.ts";
import { deliverChanges } from "#services/coreChanges.ts";
import { identityProvider } from "#services/identityProvider.ts";
import type { Services } from "#services/services.ts";
import { TranscriberUnavailableError } from "#transcribe/types.ts";
import { parsePublicUrl, safeFetch } from "#utils/ssrf.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";
import { startObjectAgent } from "./agent.ts";
import { currentCore } from "./core.ts";
import { objectImageTransformer } from "./images.ts";
import { wasmModuleParser } from "./moduleParser.ts";
import { wasmPdfReader } from "./pdf.ts";
import { QueryCache } from "./queryCache.ts";
import { createObjectSpaceDatabase } from "./spaceDatabase.ts";

function unavailable(what: string): never {
  throw new Error(`${what} is not available on Cloudflare yet`);
}

export function createCloudflareServices(fetchApi: FetchApi): Services {
  const authDb = drizzle(env.DB, { cache: new QueryCache() });

  const services: Services = {
    authDb,
    spaceDatabase: createObjectSpaceDatabase(authDb),
    identity: createIdentity(identityProvider(), {
      db: () => authDb,
      logger: appLogger,
      // An object cannot use another's sockets; they notice new groups at their next ping.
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
    jobs: {
      run: async () => unavailable("Running jobs"),
      runWorkflow: () => unavailable("Running workflows"),
      runRemote: async () => unavailable("Running on a runner"),
      answer: async () => null,
      stats: async () => ({
        active: 0,
        waiting: 0,
        queuedTotal: 0,
        succeededTotal: 0,
        failedTotal: 0,
      }),
    },
    docSerializer: poolDocSerializer,
    moduleParser: wasmModuleParser,
    mailer: {
      available: () => false,
      send: async () => unavailable("Sending email"),
    },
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
    // Workers cannot reach private networks, so a host needs no lookup before it is called.
    fetch: (
      url,
      init,
      validate = async (raw) => ({ url: parsePublicUrl(raw), addresses: [] }),
    ) => {
      assertOutsideTransaction("services.fetch");
      return safeFetch(
        (target, request) => fetch(target.url, request),
        url,
        init,
        validate,
      );
    },
    git: null,
  };

  setAuthorizationChangeHandler(publishAuthorizationChange);
  connectCore({
    locateSpace: (spaceId) => services.spaceDatabase.locate(spaceId),
    onChanges: (event) => deliverChanges(services, event),
  });
  return services;
}
