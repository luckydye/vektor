const PUBLIC_ENV = {
  VEKTOR_SITE_URL: "http://localhost",
  VEKTOR_API_URL: "http://localhost",
  VEKTOR_COLLABORATION_HOST: "localhost",
  VEKTOR_NO_AUTH: "1",
};

if (!document.getElementById("env")) {
  const script = document.createElement("script");
  script.id = "env";
  script.type = "application/json";
  script.textContent = JSON.stringify(PUBLIC_ENV);
  document.head.append(script);
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : String((input as Request).url ?? input);
  return new Response(
    JSON.stringify(url.includes("documents") ? { documents: [] } : {}),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}) as typeof fetch;

class InertWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = InertWebSocket.CLOSED;
  readonly url: string;
  onopen: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  onmessage: unknown = null;
  constructor(url: string | URL) {
    super();
    this.url = String(url);
  }
  send(): void {}
  close(): void {}
}
globalThis.WebSocket = InertWebSocket as unknown as typeof WebSocket;
