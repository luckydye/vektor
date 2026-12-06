import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import {
  type ConnectValidated,
  type SafeFetch,
  SsrfError,
  safeFetch,
} from "#utils/ssrf.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";

const MAX_RACED_ADDRESSES = 8;
const CONNECT_STAGGER_MS = 250;
const CONNECT_RACE_TIMEOUT_MS = 5_000;

function after<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(value), ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

function whenFailed(attempt: Promise<unknown>): Promise<null> {
  return attempt.then(
    () => new Promise<null>(() => {}),
    () => null,
  );
}

async function pickAddress(addresses: string[], url: URL): Promise<string> {
  const candidates = addresses.slice(0, MAX_RACED_ADDRESSES);
  if (candidates.length === 1) return candidates[0];

  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const attempts: Promise<string>[] = [];
  let winner: string | undefined;

  for (const [index, address] of candidates.entries()) {
    attempts.push(
      (async () => {
        if (index > 0) {
          await Promise.race([
            after(index * CONNECT_STAGGER_MS, null),
            whenFailed(attempts[index - 1]),
          ]);
          if (winner) throw new SsrfError(`${address} was not needed`);
        }
        const socket = await Bun.connect({
          hostname: address,
          port,
          socket: { data() {}, error() {}, close() {} },
        });
        socket.end();
        winner ??= address;
        return address;
      })(),
    );
  }

  const decided = await Promise.race([
    Promise.any(attempts).catch(() => candidates[0]),
    after(CONNECT_RACE_TIMEOUT_MS, candidates[0]),
  ]);
  winner ??= decided;
  return decided;
}

const connectPinned: ConnectValidated = async (target, init) => {
  if (target.addresses.length === 0) return await fetch(target.url, init);

  const hostname = target.url.hostname;
  const headers = new Headers(init.headers);
  headers.set("Host", target.url.host);

  const request: BunFetchRequestInit = { ...init, headers };
  if (target.url.protocol === "https:") {
    request.tls = {
      serverName: hostname,
      checkServerIdentity: (_peerName, cert) => checkServerIdentity(hostname, cert),
    };
  }

  const address = await pickAddress(target.addresses, target.url);
  const pinned = new URL(target.url.toString());
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return await fetch(pinned, request);
};

export function createBunFetch(): SafeFetch {
  return (url, init, validate) => {
    assertOutsideTransaction("platform.fetch");
    return safeFetch(connectPinned, url, init, validate);
  };
}
