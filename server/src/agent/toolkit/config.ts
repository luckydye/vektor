import type { ConnectOffer } from "#agent/tools/connectIntegration.ts";
import type { ChatDocumentChange } from "#core/types.ts";
import type { PdfReader } from "#files/pdf.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

export type AgentSpace = { id: string; name: string; jobToken: string };

export type FetchApi = (url: URL, init?: RequestInit) => Promise<Response>;

export type ApiConfig = {
  /** How requests to `apiUrl`, Vektor's own API, get there. */
  fetchApi: FetchApi;
  apiUrl: string;
  spaceId: string;
  jobToken?: string;
  accessToken?: string;
};

/** Who the tools act for, and what they may reach. */
export type ToolConfig = ApiConfig & {
  fetch: SafeFetch;
  pdf: PdfReader;
  documentId?: string;
  chatSessionId?: string;
  connectOffers?: ConnectOffer[];
  connectedProviders?: string[];
  spaces?: AgentSpace[];
  localFiles?: boolean;
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
  knownDocuments?: Map<string, { title?: string; slug?: string }>;
  onDocumentChange?: (change: ChatDocumentChange) => void;
};
