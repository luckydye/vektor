import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyEditOperations,
  type EditOperation,
  parseJsonPath,
} from "#documents/edit.ts";
import {
  decodeCanvasOps,
  WsMsgType,
  wsDecode,
  wsDecodeDocumentFrame,
  wsDecodeYjsUpdate,
  wsEncode,
  wsEncodeDocumentFrame,
  wsEncodeYjsUpdate,
} from "#realtime/protocol.ts";
import {
  decodeObjectPayload,
  type ObjectRecord,
  recordPayload,
} from "../../packages/canvas/src/document/format/records.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7477;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let testSpaceId: string;

async function createDocument(content: string, type?: string): Promise<string> {
  const response = await apiRequest(`/api/v1/spaces/${testSpaceId}/documents`, {
    method: "POST",
    body: JSON.stringify({
      content,
      properties: { title: "Edit Test" },
      ...(type ? { type } : {}),
    }),
  });
  expect(response.status).toBe(201);
  const data = await response.json();
  return data.document.id;
}

async function readContent(documentId: string, query = ""): Promise<string> {
  const response = await apiRequest(
    `/api/v1/spaces/${testSpaceId}/documents/${documentId}${query}`,
  );
  expect(response.status).toBe(200);
  const data = await response.json();
  return data.document.content;
}

async function editDocument(
  documentId: string,
  operations: unknown[],
): Promise<Response> {
  return apiRequest(`/api/v1/spaces/${testSpaceId}/documents/${documentId}/edit`, {
    method: "POST",
    body: JSON.stringify({ operations }),
  });
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
  });

  await waitForServer(BASE_URL);

  const response = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Edit Test Space", slug: "edit-test" }),
  });
  expect(response.status).toBe(201);
  testSpaceId = (await response.json()).space.id;
});

afterAll(() => {
  serverProcess?.kill();
});

describe("Document edit operations", () => {
  it("applies line operations without a live room", async () => {
    const documentId = await createDocument("<h1>Title</h1>\n<p>one</p>\n<p>two</p>");

    let response = await editDocument(documentId, [
      { op: "insert", line: "2", content: "<p>inserted</p>" },
    ]);
    expect(response.status).toBe(200);
    expect((await response.json()).live).toBe(false);
    expect(await readContent(documentId)).toBe(
      "<h1>Title</h1>\n<p>inserted</p>\n<p>one</p>\n<p>two</p>",
    );

    response = await editDocument(documentId, [
      { op: "replace", range: "3:4", content: "<p>replaced</p>" },
      { op: "delete", range: "2" },
    ]);
    expect(response.status).toBe(200);
    expect(await readContent(documentId)).toBe("<h1>Title</h1>\n<p>replaced</p>");

    response = await editDocument(documentId, [
      { op: "insert", line: "$", content: "<p>appended</p>" },
    ]);
    expect(response.status).toBe(200);
    expect(await readContent(documentId)).toBe(
      "<h1>Title</h1>\n<p>replaced</p>\n<p>appended</p>",
    );
  });

  it("appends without a live room without re-parsing the whole document", async () => {
    const documentId = await createDocument("<p>a</p><p>b</p>");
    const response = await editDocument(documentId, [
      { op: "insert", line: "$", content: "<p>c</p>" },
    ]);
    expect(response.status).toBe(200);
    expect((await response.json()).live).toBe(false);
    expect(await readContent(documentId)).toBe("<p>a</p><p>b</p>\n<p>c</p>");
  });

  it("normalizes compact single-line html for line edits and live reads", async () => {
    const documentId = await createDocument("<h1>Title</h1><p>one</p><p>two</p>");

    expect(await readContent(documentId, "?live=true")).toBe(
      "<h1>Title</h1>\n<p>one</p>\n<p>two</p>",
    );

    const response = await editDocument(documentId, [{ op: "delete", range: "2" }]);
    expect(response.status).toBe(200);
    expect(await readContent(documentId)).toBe("<h1>Title</h1>\n<p>two</p>");
  });

  it("applies regex substitutions and preserves unicode", async () => {
    const documentId = await createDocument(
      "<p>Antworte mit&nbsp;🔴 ROT oder 🟢 GRÜN für die Seite.</p>\n" +
        '<p><user-mention email="t@v.de">@Tim</user-mention> is cool.</p>',
    );

    const response = await editDocument(documentId, [
      { op: "sub", pattern: "<user-mention[^>]*>.*?</user-mention>", replacement: "" },
    ]);
    expect(response.status).toBe(200);

    const content = await readContent(documentId);
    expect(content).not.toContain("user-mention");
    expect(content).toContain("🔴 ROT oder 🟢 GRÜN für die Seite");
    expect(content).toContain("<p> is cool.</p>");

    const miss = await editDocument(documentId, [
      { op: "sub", pattern: "does-not-exist-anywhere", replacement: "x" },
    ]);
    expect(miss.status).toBe(400);
  });

  it("applies json operations", async () => {
    const documentId = await createDocument(
      JSON.stringify({ config: { timeout: 10 }, items: [1, 2] }),
    );

    const response = await editDocument(documentId, [
      { op: "set", path: ".config.timeout", value: 30 },
      { op: "push", path: ".items", value: { name: "new" } },
      { op: "unset", path: ".items[0]" },
    ]);
    expect(response.status).toBe(200);
    expect(JSON.parse(await readContent(documentId))).toEqual({
      config: { timeout: 30 },
      items: [2, { name: "new" }],
    });
  });

  it("rejects invalid operations", async () => {
    const documentId = await createDocument("<p>one</p>");

    expect((await editDocument(documentId, [{ op: "delete", range: "9" }])).status).toBe(
      400,
    );
    expect((await editDocument(documentId, [{ op: "nope" }])).status).toBe(400);
    expect(
      (await editDocument(documentId, [{ op: "set", path: ".a", value: 1 }])).status,
    ).toBe(400);
  });

  it("rejects prototype-polluting json paths with a 400", async () => {
    const documentId = await createDocument(JSON.stringify({ a: 1 }));

    for (const path of [
      ".__proto__.polluted",
      '["constructor"]["prototype"].polluted',
      ".constructor.prototype.polluted",
      ".a.__proto__.polluted",
    ]) {
      const response = await editDocument(documentId, [
        { op: "set", path, value: "PWNED" },
      ]);
      expect(response.status, path).toBe(400);
    }

    expect(JSON.parse(await readContent(documentId))).toEqual({ a: 1 });
    expect(
      (await editDocument(documentId, [{ op: "unset", path: ".polluted" }])).status,
    ).toBe(400);
  });

  it("applies edits through a live Yjs room and broadcasts to clients", async () => {
    const documentId = await createDocument("<h1>Title</h1>\n<p>one</p>\n<p>two</p>");

    const ws = new WebSocket(`${BASE_URL.replace("http", "ws")}/events/${testSpaceId}`);
    ws.binaryType = "arraybuffer";

    const frames: { type: number; payload: Uint8Array }[] = [];
    const waitForFrame = (type: number): Promise<Uint8Array> =>
      new Promise((resolve, reject) => {
        const existing = frames.find((frame) => frame.type === type);
        if (existing) {
          frames.splice(frames.indexOf(existing), 1);
          resolve(existing.payload);
          return;
        }
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for frame ${type}`)),
          5000,
        );
        const check = (frame: { type: number; payload: Uint8Array }) => {
          if (frame.type === type) {
            clearTimeout(timer);
            frames.splice(frames.indexOf(frame), 1);
            resolve(frame.payload);
            return true;
          }
          return false;
        };
        pendingChecks.push(check);
      });
    const pendingChecks: ((frame: { type: number; payload: Uint8Array }) => boolean)[] =
      [];

    ws.addEventListener("message", (event) => {
      const frame = wsDecode(new Uint8Array(event.data as ArrayBuffer));
      for (let i = 0; i < pendingChecks.length; i++) {
        if (pendingChecks[i]?.(frame)) {
          pendingChecks.splice(i, 1);
          return;
        }
      }
      frames.push(frame);
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("websocket error")));
    });

    ws.send(wsEncode(WsMsgType.YjsJoin, { documentId }));
    const statePayload = await waitForFrame(WsMsgType.YjsUpdate);
    const clientDoc = new Y.Doc();
    Y.applyUpdate(clientDoc, wsDecodeYjsUpdate(statePayload).update);

    const stateBefore = Y.encodeStateVector(clientDoc);
    const fragment = clientDoc.getXmlFragment("default");
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("from client")]);
    fragment.push([paragraph]);
    ws.send(wsEncodeYjsUpdate(documentId, Y.encodeStateAsUpdate(clientDoc, stateBefore)));
    await new Promise((resolve) => setTimeout(resolve, 250));

    const response = await editDocument(documentId, [
      { op: "replace", range: "2", content: "<p>EDITED</p>" },
    ]);
    expect(response.status).toBe(200);
    expect((await response.json()).live).toBe(true);

    const broadcastPayload = await waitForFrame(WsMsgType.YjsUpdate);
    Y.applyUpdate(clientDoc, wsDecodeYjsUpdate(broadcastPayload).update);

    const presencePayload = await waitForFrame(WsMsgType.PresenceUpdate);
    const { presence } = JSON.parse(new TextDecoder().decode(presencePayload)) as {
      presence: {
        room: string;
        clientId: string;
        user: { id: string; name: string };
        state: { kind: string; selection: { anchor: object; head: object } | null };
      };
    };
    expect(presence.clientId).toBe("agent");
    expect(presence.user.name).toBe("Agent");
    expect(presence.room).toBe(documentId);
    expect(presence.state.kind).toBe("editor");
    expect(presence.state.selection).not.toBeNull();
    const anchor = Y.createRelativePositionFromJSON(presence.state.selection?.anchor);
    const head = Y.createRelativePositionFromJSON(presence.state.selection?.head);
    expect(
      Y.createAbsolutePositionFromRelativePosition(anchor, clientDoc),
    ).not.toBeNull();
    expect(Y.createAbsolutePositionFromRelativePosition(head, clientDoc)).not.toBeNull();

    const persisted = await readContent(documentId);
    expect(persisted).toContain("<p>EDITED</p>");
    expect(persisted).toContain("from client");
    expect(persisted).not.toContain("<p>one</p>");

    const unsavedStateBefore = Y.encodeStateVector(clientDoc);
    const unsaved = new Y.XmlElement("paragraph");
    unsaved.insert(0, [new Y.XmlText("unsaved change")]);
    fragment.push([unsaved]);
    ws.send(
      wsEncodeYjsUpdate(documentId, Y.encodeStateAsUpdate(clientDoc, unsavedStateBefore)),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(await readContent(documentId, "?live=true")).toContain("unsaved change");
    expect(await readContent(documentId)).not.toContain("unsaved change");

    ws.close();
  });

  it("appends and prepends incrementally through a live Yjs room", async () => {
    const documentId = await createDocument("<h1>Title</h1>\n<p>one</p>");

    const ws = new WebSocket(`${BASE_URL.replace("http", "ws")}/events/${testSpaceId}`);
    ws.binaryType = "arraybuffer";
    const updates: Uint8Array[] = [];
    const presenceFrames: Uint8Array[] = [];
    ws.addEventListener("message", (event) => {
      const frame = wsDecode(new Uint8Array(event.data as ArrayBuffer));
      if (frame.type === WsMsgType.YjsUpdate) updates.push(frame.payload);
      else if (frame.type === WsMsgType.PresenceUpdate)
        presenceFrames.push(frame.payload);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("websocket error")));
    });

    ws.send(wsEncode(WsMsgType.YjsJoin, { documentId }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const clientDoc = new Y.Doc();
    for (const payload of updates.splice(0)) {
      Y.applyUpdate(clientDoc, wsDecodeYjsUpdate(payload).update);
    }

    const stateBefore = Y.encodeStateVector(clientDoc);
    const clientPara = new Y.XmlElement("paragraph");
    clientPara.insert(0, [new Y.XmlText("from client")]);
    clientDoc.getXmlFragment("default").push([clientPara]);
    ws.send(wsEncodeYjsUpdate(documentId, Y.encodeStateAsUpdate(clientDoc, stateBefore)));
    await new Promise((resolve) => setTimeout(resolve, 250));

    const appendRes = await editDocument(documentId, [
      { op: "insert", line: "$", content: "<p>appended</p>" },
    ]);
    expect(appendRes.status).toBe(200);
    expect((await appendRes.json()).live).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(updates.length).toBeGreaterThan(0);
    for (const payload of updates.splice(0)) {
      Y.applyUpdate(clientDoc, wsDecodeYjsUpdate(payload).update);
    }
    expect(presenceFrames.length).toBeGreaterThan(0);

    const prependRes = await editDocument(documentId, [
      { op: "insert", line: "1", content: "<p>prepended</p>" },
    ]);
    expect(prependRes.status).toBe(200);

    const persisted = await readContent(documentId);
    expect(persisted).toContain("<p>appended</p>");
    expect(persisted).toContain("<p>prepended</p>");
    expect(persisted).toContain("from client");
    expect(persisted).toContain("<h1>Title</h1>");
    expect(persisted).toContain("<p>one</p>");
    expect(persisted.indexOf("prepended")).toBeLessThan(persisted.indexOf("Title"));
    expect(persisted.indexOf("<p>one</p>")).toBeLessThan(persisted.indexOf("appended"));

    ws.close();
  });

  it("applies canvas edits as records to the canvas room", async () => {
    const documentId = await createDocument(
      JSON.stringify({
        version: 1,
        shapes: [
          {
            id: "shape-1",
            type: "note",
            frame: { x: 0, y: 0, width: 240, height: 150, rotation: 0 },
            style: { color: "#fef3c7" },
            data: { text: "existing" },
            updatedAt: 1,
          },
        ],
        strokes: [],
      }),
      "canvas",
    );

    const ws = new WebSocket(`${BASE_URL.replace("http", "ws")}/events/${testSpaceId}`);
    ws.binaryType = "arraybuffer";
    const records: ObjectRecord[] = [];
    const presenceFrames: Uint8Array[] = [];
    let joined = false;
    ws.addEventListener("message", (event) => {
      const frame = wsDecode(new Uint8Array(event.data as ArrayBuffer));
      if (frame.type === WsMsgType.CanvasJoined) joined = true;
      else if (frame.type === WsMsgType.CanvasOps) {
        const ops = decodeCanvasOps(wsDecodeDocumentFrame(frame.payload).payload, false);
        for (const record of ops.records) {
          records.push(decodeObjectPayload(recordPayload(record)));
        }
      } else if (frame.type === WsMsgType.PresenceUpdate)
        presenceFrames.push(frame.payload);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("websocket error")));
    });

    ws.send(wsEncodeDocumentFrame(WsMsgType.CanvasJoin, documentId, new Uint8Array(0)));
    ws.send(
      wsEncode(WsMsgType.PresenceJoin, {
        room: documentId,
        clientId: "canvas-client",
        user: { id: "canvas-client", name: "Canvas Client" },
      }),
    );
    while (!joined) await new Promise((resolve) => setTimeout(resolve, 50));

    const response = await editDocument(documentId, [
      {
        op: "push",
        path: ".shapes",
        value: {
          id: "shape-story",
          type: "note",
          frame: { x: 300, y: 100, width: 240, height: 150, rotation: 0 },
          style: { color: "#fff7ed" },
          data: { text: "a short story" },
          updatedAt: 2,
        },
      },
      { op: "set", path: ".shapes[0].style.color", value: "#000000" },
    ]);
    expect(response.status).toBe(200);
    expect((await response.json()).live).toBe(true);

    while (records.length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
    const story = records.find((record) => record.id === "shape-story");
    expect(story?.full).toBe(true);
    expect(story?.body.length).toBeGreaterThan(0);
    const recolour = records.find((record) => record.id === "shape-1");
    expect(recolour?.groups.flatMap((group) => group.entries)).toContainEqual([
      "style.color",
      "#000000",
    ]);

    const persisted = JSON.parse(await readContent(documentId));
    expect(persisted.shapes.map((shape: { id: string }) => shape.id).sort()).toEqual([
      "shape-1",
      "shape-story",
    ]);
    expect(
      persisted.shapes.find((shape: { id: string }) => shape.id === "shape-story").data
        .text,
    ).toBe("a short story");

    while (presenceFrames.length < 1)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const { presence } = JSON.parse(
      new TextDecoder().decode(presenceFrames[presenceFrames.length - 1]!),
    ) as {
      presence: {
        clientId: string;
        user: { name: string };
        state: {
          kind: string;
          pointer: { x: number; y: number } | null;
          selectionIds: string[];
        };
      };
    };
    expect(presence.clientId).toBe("agent");
    expect(presence.user.name).toBe("Agent");
    expect(presence.state.kind).toBe("canvas");
    expect(presence.state.pointer).not.toBeNull();
    expect(presence.state.selectionIds).toContain("shape-story");

    ws.close();
  });
});

describe("Document edit json paths cannot reach the prototype chain", () => {
  const content = JSON.stringify({ config: { timeout: 10 }, items: [1, 2] });
  const pollutingPaths = [
    ".__proto__.polluted",
    '["constructor"]["prototype"].polluted',
    ".constructor.prototype.polluted",
    ".config.__proto__.polluted",
    '.config["constructor"]["prototype"].polluted',
    ".items[0].__proto__.polluted",
  ];

  it("parses paths without deciding key policy", () => {
    expect(parseJsonPath(".__proto__.polluted")).toEqual(["__proto__", "polluted"]);
    expect(parseJsonPath('.config.timeout["weird key"][2]')).toEqual([
      "config",
      "timeout",
      "weird key",
      2,
    ]);
  });

  it("rejects set/push/unset on prototype paths without polluting", () => {
    for (const path of pollutingPaths) {
      const operations: EditOperation[] = [
        { op: "set", path, value: "PWNED" },
        { op: "push", path, value: "PWNED" },
        { op: "unset", path },
      ];
      for (const operation of operations) {
        expect(
          () => applyEditOperations(content, [operation]),
          `${operation.op} ${path}`,
        ).toThrow();
      }
    }

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).prototype).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it("treats a dangerous key as ordinary data, and lets it be deleted again", () => {
    const stored = '{"__proto__":{"x":1},"prototype":{"status":"draft"},"a":1}';

    const written = applyEditOperations(stored, [
      { op: "set", path: ".prototype", value: { status: "done" } },
      { op: "set", path: ".constructor", value: "Foo" },
    ]);
    expect(JSON.parse(written)).toEqual(
      JSON.parse(
        '{"__proto__":{"x":1},"prototype":{"status":"done"},"constructor":"Foo","a":1}',
      ),
    );

    const cleaned = applyEditOperations(stored, [{ op: "unset", path: ".__proto__" }]);
    expect(cleaned).not.toContain("__proto__");
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.getPrototypeOf(JSON.parse(cleaned))).toBe(Object.prototype);
  });

  it("does not observe inherited keys on an operable path", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    Object.defineProperty(Object.prototype, "inheritedKey", {
      value: ["from prototype"],
      configurable: true,
    });
    try {
      expect(() =>
        applyEditOperations(content, [{ op: "unset", path: ".inheritedKey" }]),
      ).toThrow();
      expect(() =>
        applyEditOperations(content, [
          { op: "push", path: ".inheritedKey", value: "PWNED" },
        ]),
      ).toThrow();
      expect(() =>
        applyEditOperations(content, [
          { op: "set", path: ".inheritedKey.deep", value: "PWNED" },
        ]),
      ).toThrow();
      expect(proto.inheritedKey).toEqual(["from prototype"]);
    } finally {
      delete proto.inheritedKey;
    }
  });

  it("still applies ordinary json operations", () => {
    const result = applyEditOperations(content, [
      { op: "set", path: ".config.timeout", value: 30 },
      { op: "set", path: ".config.retries", value: 2 },
      { op: "push", path: ".items", value: { name: "new" } },
      { op: "unset", path: ".items[0]" },
    ]);
    expect(JSON.parse(result)).toEqual({
      config: { timeout: 30, retries: 2 },
      items: [2, { name: "new" }],
    });
  });
});
