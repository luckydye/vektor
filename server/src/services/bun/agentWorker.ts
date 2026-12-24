/// <reference lib="webworker" />
import {
  type AgentWorkerRequest,
  type AgentWorkerResponse,
  createAgentRuntime,
} from "#agent/runtime.ts";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { createBunFetch } from "./fetch.ts";
import { getNativeExec } from "./native.ts";
import { nativePdfReader } from "./pdf.ts";

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<AgentWorkerRequest>) => void) | null;
  postMessage: (message: AgentWorkerResponse) => void;
};

const receive = createAgentRuntime({
  fetch: createBunFetch(),
  fetchApi: fetchApiByUrl,
  pdf: nativePdfReader,
  vm: getNativeExec,
  post: (message) => ctx.postMessage(message),
});

ctx.onmessage = (event) => receive(event.data);
