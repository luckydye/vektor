/** What a Vektor job can call besides the job library's own functions. */
export const VEKTOR_JOB_GLOBALS = String.raw`
(call, request) => {
  const g = {};

  // This instance's own API, authenticated by the host. Job fetch cannot reach
  // loopback, so this is the only way to a local endpoint.
  g.apiFetch = (path, init) => request("apiFetch", String(path), init);

  g.agentPrompt = (text, options) => call("agentPrompt", text, options);

  // Host-side because the addon that does it is native; a guest-JS resize of a
  // photo costs minutes in the interpreter.
  g.image = {
    metadata: (bytes) => call("imageMetadata", bytes),
    transform: (bytes, options) => call("imageTransform", bytes, options),
  };

  // ── space capabilities ─────────────────────────────────────────────────────
  g.uploadArtifact = (filename, content, mimeType) => call("uploadArtifact", filename, content, mimeType);
  g.readDocument = (documentId) => call("readDocument", documentId);
  g.writeDocument = (documentId, content, type) => call("writeDocument", documentId, content, type);
  g.createDocument = (content, options) => call("createDocument", content, options);
  g.searchDocuments = (query, limit) => call("searchDocuments", query, limit);
  g.notifyInitiator = (documentId) => call("notifyInitiator", documentId);
  g.getSecret = (name) => call("getSecret", name);

  // ── disk cache, scoped to this job ─────────────────────────────────────────
  g.jobCache = {
    get: (key) => call("cacheGet", key),
    set: (key, value, options) => call("cacheSet", key, value, options),
    delete: (key) => call("cacheDelete", key),
    async remember(key, produce, options) {
      const hit = await g.jobCache.get(key);
      if (hit && hit.hit) return hit.value;
      const value = await produce();
      await g.jobCache.set(key, value, options);
      return value;
    },
  };

  g.spreadsheet = {
    toRows: (bytes, options) => call("spreadsheetToRows", bytes, options),
  };
  return g;
}
`;
