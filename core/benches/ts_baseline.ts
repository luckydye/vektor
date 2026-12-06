// TS baseline for core/benches/space.rs: the same operations through the TS data
// layer, on a copy of the generated bench space (it writes).
// Usage, from server/: VEKTOR_DATA_DIR=<copy of core/target/bench-space> AUTH_SECRET=x
//   bun ../core/benches/ts_baseline.ts [name filter]
const S = `${import.meta.dir}/../../server/src`;
const { createBunPlatform } = await import(`${S}/platform/bun/index.ts`);
const { openSpaceStore } = await import(`${S}/db/client/store.ts`);
const docs = await import(`${S}/db/space/documents.ts`);
const props = await import(`${S}/db/space/properties.ts`);
const search = await import(`${S}/db/space/search.ts`);
const chat = await import(`${S}/db/space/chatSessions.ts`);
const events = await import(`${S}/events/events.ts`);
const catalog = await import(`${S}/series/catalog.ts`);

const platform = createBunPlatform();
const s = await openSpaceStore(platform, "space_bench");
const MID = "doc_b5000";
const DEEP = "doc_chain_63";
const USER = "user_bench";

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const pick = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];
  return { n: samples.length, median: pick(0.5), p10: pick(0.1), p90: pick(0.9) };
}

async function bench(name: string, fn: () => Promise<unknown>, ms = 4000, warm = 1000) {
  const warmEnd = performance.now() + warm;
  while (performance.now() < warmEnd) await fn();
  const samples: number[] = [];
  const end = performance.now() + ms;
  while (performance.now() < end || samples.length < 10) {
    const t = Bun.nanoseconds();
    await fn();
    samples.push((Bun.nanoseconds() - t) / 1000);
  }
  const r = stats(samples);
  console.log(`${name.padEnd(36)} median ${r.median.toFixed(1).padStart(10)} us  [p10 ${r.p10.toFixed(1)}, p90 ${r.p90.toFixed(1)}]  n=${r.n}`);
}

const only = process.argv[2];
const run = (name: string, fn: () => Promise<unknown>, ms?: number, warm?: number) =>
  !only || name.includes(only) ? bench(name, fn, ms, warm) : Promise.resolve();

await run("read/open_document", async () => [await docs.getDocument(s, MID), await docs.getDocumentContent(s, MID)]);
await run("read/children_of_mid_doc", () => docs.getDocumentChildren(s, MID, null));
await run("read/list_documents_page", () => docs.listDocuments(s, { limit: 50, viewer: null }));
await run("read/breadcrumbs_depth_64", () => docs.getDocumentBreadcrumbs(s, DEEP));
await run("read/list_category_page", () =>
  search.searchDocuments(s, null, "", { limit: 50, filters: [{ key: "category", value: "cat-3" }] }),
);
await run("read/filter_two_props_sorted_page", () =>
  search.searchDocuments(s, null, "", {
    limit: 50,
    filters: [
      { key: "status", value: "done" },
      { key: "priority", value: "2" },
    ],
  }),
);
await run("read/property_keys", () => props.listSpaceProperties(s));
let n = 0;
await run("write/patch_properties", () => props.patchDocumentProperties(s, MID, { k0: `patched ${++n}` }, USER));
await run("write/append_chat_message", () =>
  chat.appendChatMessages(s, "chat_bench", [
    { role: "user", content: "a benchmark message of ordinary length", visible: true, metadata: {} },
  ]),
);
let series = 0;
await run(
  "write/ingest_10k_points_in_1k_batches",
  async () => {
    const name = `ts.series.${++series}`;
    await catalog.declareSeries(s, { name, kind: "log", documentId: null, createdBy: USER });
    const now = Date.now();
    for (let b = 0; b < 10; b++) {
      const batch = Array.from({ length: 1000 }, (_, i) => ({ ts: now - 3_600_000 + (b * 1000 + i) * 300, type: "tick", v: i }));
      await events.ingestPoints(s, name, batch);
    }
  },
  8000,
  0,
);
process.exit(0);

