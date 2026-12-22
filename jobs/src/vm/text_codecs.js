(() => {
  const g = globalThis;

  // ── text encoding ──────────────────────────────────────────────────────────
  // UTF-8 goes through the native codec: a per-character loop in the
  // interpreter costs seconds per megabyte, and jobs decode every entry of a
  // downloaded archive. Latin-1 is the byte-to-code-unit map jobs use to hold
  // binary data (PDF streams, archives) in a string, so it maps one byte to one
  // unit and stays a native fromCharCode call per chunk.
  const LATIN1_LABELS = new Set(["latin1", "iso-8859-1", "iso8859-1", "l1", "binary"]);
  const latin1Decode = (bytes) => {
    const view =
      bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : ArrayBuffer.isView(bytes)
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : null;
    if (view === null) return "";
    let text = "";
    for (let i = 0; i < view.length; i += 0x8000) {
      text += String.fromCharCode(...view.subarray(i, i + 0x8000));
    }
    return text;
  };

  g.TextEncoder = class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(input = "") { return __utf8Encode(String(input)); }
  };

  g.TextDecoder = class TextDecoder {
    constructor(encoding = "utf-8") {
      this.encoding = String(encoding).toLowerCase();
      this.latin1 = LATIN1_LABELS.has(this.encoding);
      if (!this.latin1 && this.encoding !== "utf-8" && this.encoding !== "utf8") {
        throw new RangeError(
          "Unsupported encoding: " + encoding + " (utf-8 and latin1 are supported)",
        );
      }
    }
    decode(bytes) {
      if (bytes == null) return "";
      return this.latin1 ? latin1Decode(bytes) : __utf8Decode(bytes);
    }
  };

  // btoa/atob are native for the same reasons as the text codecs: a job may
  // base64 an entire file, and the native side enforces the real semantics —
  // these convert binary strings (one byte per code unit), and reject input that
  // is not one rather than silently truncating it.
  g.btoa = (input) => __b64Encode(String(input));
  g.atob = (input) => __b64Decode(String(input));
})();
