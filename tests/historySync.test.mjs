import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../sync-worker/worker.js";
import * as relayLimits from "../sync-worker/limits.js";
import * as client from "../background/constants.js";
import { requestHistorySync } from "../background/network.js";
import { historyKeys, openHistory, sealHistory } from "../background/historyCrypto.js";
import { createConfigHandlers } from "../background/handlers/configHandlers.js";

const origin = "https://sync.example.org";
const token = "f".repeat(64);
const hash = value => createHash("sha256").update(value).digest("hex");
const recovery = "kd2-" + "a".repeat(64);
const keyId = hash("KDownloader/v2/key/" + recovery);
const row = postId => ({
  source: "default", service: "test", userId: "test", postId: String(postId), status: "complete",
  totalCount: 1, successCount: 1, failedCount: 0, updatedAt: "2026-12-26T04:00:00.000Z",
});

test("standalone Relay deployment shares the client limits and initializes its bound D1 database", async () => {
  for (const key of ["HISTORY_SYNC_LIMIT", "HISTORY_SYNC_BYTES"]) assert.equal(relayLimits[key], client[key]);
  const source = file => readFile(new URL("../sync-worker/" + file, import.meta.url), "utf8");
  assert.doesNotMatch(await source("worker.js"), /from ["']\.\.\//);
  assert.match(await source("wrangler.toml"), /binding = "DB"/);
  assert.match(await source(".dev.vars.example"), /^DEVICE_KEYS=\{\}/);
  const { scripts } = JSON.parse(await source("package.json"));
  assert.match(scripts.deploy, /wrangler d1 execute DB --remote --file=schema.sql --yes && wrangler deploy/);
  const db = new DatabaseSync(":memory:");
  try {
    const schema = await source("schema.sql");
    db.exec(schema);
    const epoch = db.prepare("SELECT value FROM epoch").get().value;
    db.exec(schema);
    assert.equal(db.prepare("SELECT value FROM epoch").get().value, epoch);
  } finally { db.close(); }
});

test("one-time Relay migration preserves encrypted rows, epochs and sequence gaps", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const schema = await readFile(new URL("../sync-worker/schema.sql", import.meta.url), "utf8");
  const migrate = await readFile(new URL("../sync-worker/migrate-v3.sql", import.meta.url), "utf8");
  db.exec(schema.split("CREATE INDEX IF NOT EXISTS history_bucket")[0].replace("sender TEXT,", ""));
  db.exec("INSERT INTO history VALUES(37,'test','0123','opaque')");
  const read = () => db.prepare("SELECT seq,vault,identity,record,value FROM history CROSS JOIN epoch").all();
  const before = read();
  db.exec(migrate);
  assert.throws(() => db.exec(migrate), /duplicate column/);
  db.exec(schema);
  assert.deepEqual(read(), before);
  assert.equal(db.prepare("SELECT sender FROM history").get().sender, null);
  assert.equal(db.prepare("INSERT INTO history(vault,identity,record) VALUES('test','abc','data')").run().lastInsertRowid, 38);
});

async function relayFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(await readFile(new URL("../sync-worker/schema.sql", import.meta.url), "utf8"));
  const second = "c".repeat(64);
  const calls = [];
  const env = {
    DEVICE_KEYS: JSON.stringify({ [hash(token)]: { vault: "test", keyId }, [hash(second)]: { vault: "second", keyId } }),
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return { first: key => stmt.get()[key], bind: (...params) => () => ({ results: stmt.all(...params) }) };
      },
      batch(queries) {
        calls.push(queries.length);
        db.exec("BEGIN");
        try {
          const results = queries.map(query => query());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const send = (body, key = token) => worker.fetch(new Request(origin + "/v3/history", {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  return { db, env, send, second, calls };
}

test("worker authenticates before querying, isolates vaults and paginates idempotent batches", async t => {
  const { db, env, send, second, calls } = await relayFixture(t);
  assert.equal((await worker.fetch(new Request(origin + "/v1/history"), env)).status, 404);
  assert.equal((await worker.fetch(new Request(origin + "/v2/history"), env)).status, 404);
  assert.equal((await send(undefined, "x")).status, 401);
  assert.deepEqual(calls, []);
  const { epoch } = await (await send()).json();
  const sync = { epoch, keys: await historyKeys(recovery, epoch, keyId) };
  const sender = crypto.randomUUID(), peer = crypto.randomUUID();
  const post = (records, cursor = 0, device = sender) => send({ op: "sync", sender: device, records, cursor, epoch, keyId });
  assert.equal((await post([row(1), { ...row(2), source: "invalid" }])).status, 400);
  assert.equal((await post(Array(client.HISTORY_SYNC_LIMIT + 1).fill(row(0)))).status, 400);
  assert.equal((await send({ op: "summary", epoch: "stale", keyId })).status, 409);
  assert.equal((await send({ op: "summary", epoch, keyId: hash("bad") })).status, 409);
  assert.deepEqual((await (await post([])).json()).changes, []);
  const rows = Array.from({ length: client.HISTORY_SYNC_LIMIT }, (_, i) => row(i));
  const sealed = await sealHistory(sync, rows);
  const first = await (await post(sealed)).json();
  assert.deepEqual(first.changes, []);
  assert.equal(first.cursor, rows.length);
  const summary = async () => (await send({ op: "summary", epoch, keyId })).json();
  const snapshot = await summary();
  calls.length = 0;
  assert.deepEqual(await summary(), snapshot);
  assert.deepEqual(calls, [1]);
  const replay = await (await post(await sealHistory(sync, [row(0), { ...row(0), source: "coomerfans" }]))).json();
  assert.deepEqual(replay.changes, []);
  assert.ok(replay.cursor > first.cursor);
  const response = await (await post([], 0, peer)).json();
  assert.equal(response.more, true);
  assert.equal(response.cursor, first.cursor);
  assert.deepEqual((await openHistory(sync, response.changes)).map(c => c.record), rows);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM history").all()), /userId|postId|coomerfans|kd2-/);
  const next = await (await post([], response.cursor, peer)).json();
  assert.equal(next.changes.length, 1);
  assert.equal((await openHistory(sync, next.changes))[0].record.source, "coomerfans");
  const other = await (await send(undefined, second)).json();
  const empty = await (await send({ op: "sync", sender, records: [], cursor: 0, epoch: other.epoch, keyId }, second)).json();
  assert.deepEqual(empty.changes, []);
  const ids = sealed.map(r => r.id).sort();
  calls.length = 0;
  const diff = await (await send({ op: "ids", epoch, keyId, buckets: Object.keys(snapshot.hashes), tip: snapshot.tip, after: "" })).json();
  assert.deepEqual(diff.ids, ids);
  assert.deepEqual(calls, [2]);
  for (const [bucket, digest] of Object.entries(snapshot.hashes)) {
    assert.equal(digest, hash(ids.filter(id => id.startsWith(bucket)).join("")));
  }
  const updated = await summary();
  assert.equal(updated.tip, replay.cursor);
  assert.equal(Object.keys(updated.hashes).filter(b => updated.hashes[b] !== snapshot.hashes[b]).length, 1);
  const fetch = { op: "fetch", ids: [ids[0]], tip: snapshot.tip, epoch, keyId };
  calls.length = 0;
  assert.equal((await (await send(fetch)).json()).changes[0].record.id, ids[0]);
  assert.deepEqual(calls, [2]);
  assert.equal((await send({ ...fetch, epoch: other.epoch, tip: 0 }, second)).status, 409);
  assert.equal((await send({ ...fetch, ids: [ids[0], ids[0]] })).status, 400);
  assert.equal((await post([], replay.cursor + 1)).status, 409);
});

test("Relay validates uploads against the pre-write snapshot and rolls back an interrupted batch", async t => {
  const { db, env, send, calls } = await relayFixture(t);
  const { epoch } = await (await send()).json();
  const records = await sealHistory({ epoch, keys: await historyKeys(recovery, epoch, keyId) }, [row(1), row(2)]);
  const batch = { op: "sync", epoch, keyId, sender: crypto.randomUUID(), cursor: 0, records };
  const tip = () => db.prepare("SELECT coalesce(max(seq),0) AS tip FROM history").get().tip;
  calls.length = 0;
  for (const invalid of [{ sender: "-".repeat(36) }, { records: [records[0], null] }, { cursor: -1 },
    { records: [], padding: "a".repeat(client.HISTORY_SYNC_BYTES + 1024) }]) {
    assert.equal((await send({ ...batch, ...invalid })).status, 400);
  }
  assert.equal((await send({ ...batch, keyId: hash("another") })).status, 409);
  assert.deepEqual(calls, []);
  for (const invalid of [{ cursor: 1 }, { epoch: "test.stale" }, { epoch: "test.stale", cursor: 1 }]) {
    assert.equal((await send({ ...batch, ...invalid })).status, 409);
    assert.equal(tip(), 0);
  }
  const transaction = env.DB.batch;
  let staged;
  env.DB.batch = queries => transaction([...queries, () => {
    staged = tip();
    throw new Error("D1 batch failed");
  }]);
  assert.equal((await send(batch)).status, 503);
  assert.equal(staged, 2);
  assert.equal(tip(), 0);
  env.DB.batch = transaction;
  calls.length = 0;
  const result = await (await send(batch)).json();
  assert.equal(result.cursor, 2);
  assert.equal(tip(), 2);
  assert.deepEqual(result.changes, []);
  const peer = await (await send({ ...batch, sender: crypto.randomUUID(), records: [] })).json();
  assert.deepEqual(peer.changes.map(r => r.record), records);
  assert.equal(peer.cursor, 2);
  const idle = await (await send({ ...batch, records: [], cursor: 2 })).json();
  assert.deepEqual(idle.changes, []);
  assert.equal(idle.cursor, 2);
  assert.deepEqual(calls, [2, 1, 1]);
  for (const read of [{ op: "ids", buckets: ["01"], after: "" }, { op: "fetch", ids: [records[0].id] }]) {
    assert.equal((await send({ ...read, epoch, keyId, tip: 3 })).status, 409);
  }
});

test("Relay keeps a fixed snapshot across long buckets, page boundaries and concurrent additions", async t => {
  const { db, send, env, calls } = await relayFixture(t);
  const { epoch } = await (await send()).json();
  const insert = db.prepare("INSERT INTO history(vault,identity,record) VALUES('test',?,?)");
  const ids = Array.from({ length: 8300 }, (_, i) => (i < 4200 ? "ab" : "ef") + i.toString(16).padStart(62, "0"));
  for (const id of ids) insert.run(id, "{}");
  calls.length = 0;
  const transaction = env.DB.batch;
  const concurrent = "ef" + "f".repeat(62);
  env.DB.batch = queries => {
    const result = transaction(queries);
    if (calls.length === 1) insert.run(concurrent, "{}");
    return result;
  };
  const summary = () => send({ op: "summary", epoch, keyId }).then(result => result.json());
  const snapshot = await summary();
  env.DB.batch = transaction;
  assert.equal(snapshot.tip, ids.length);
  assert.deepEqual(snapshot.hashes, { ab: hash(ids.slice(0, 4200).join("")), ef: hash(ids.slice(4200).join("")) });
  const seen = [];
  calls.length = 0;
  for (;;) {
    const response = await send({ op: "ids", epoch, keyId, buckets: ["ef", "ab"], after: seen.at(-1) || "", tip: snapshot.tip });
    const page = await response.json();
    assert.ok(page.ids.length && page.ids.length <= 4096);
    seen.push(...page.ids);
    if (!page.more) break;
    assert.equal(page.ids.length, 4096);
  }
  assert.deepEqual(seen, ids);
  assert.deepEqual(calls, [2, 2, 2]);
  const updated = await summary();
  assert.equal(updated.tip, ids.length + 1);
  assert.equal(updated.hashes.ab, snapshot.hashes.ab);
  assert.equal(updated.hashes.ef, hash(ids.slice(4200).join("") + concurrent));
});

test("sync uses only an authorized HTTPS origin and rejects redirects and cookies", async t => {
  globalThis.chrome = { permissions: { contains: async p => p.origins[0] === origin + "/*" } };
  t.after(() => { delete globalThis.chrome; });
  const mock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, origin + "/v3/history");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    return Response.json({ version: 3, epoch: "main.abc", keyId, tip: 0 });
  });
  for (const bad of ["http://example.org", origin + "/path", origin + "?a", "https://*.example.org", "https://a@b.org"]) {
    await assert.rejects(requestHistorySync({ token, origin: bad }));
  }
  await assert.rejects(requestHistorySync({ token, origin: "https://other.example" }), /permission/);
  await assert.rejects(requestHistorySync({ token: "bad", origin }), /invalid/);
  assert.equal(mock.mock.calls.length, 0);
  assert.equal((await requestHistorySync({ token, origin })).epoch, "main.abc");
  for (const [name, handler] of Object.entries(createConfigHandlers())) {
    if (name.startsWith("historySync.")) assert.throws(() => handler({ sender: { url: "https://kemono.cr/" } }));
  }
});

test("device keys survive cloning, reject wrong recovery keys and authenticate each identity", async () => {
  const epoch = "main.123";
  const keys = await historyKeys(recovery, epoch, keyId);
  const sync = { epoch, keys: structuredClone(keys) };
  assert.equal(keys.identity.extractable, false);
  assert.equal(keys.encryption.extractable, false);
  await assert.rejects(historyKeys("kd2-" + token, epoch, keyId), /key/);
  const [first, again, other] = await sealHistory(sync, [row(1), row(1), row(2)]);
  assert.equal(first.id, again.id);
  assert.notEqual(first.iv, again.iv);
  assert.notEqual(first.data, again.data);
  const peer = { epoch, keys: await historyKeys(recovery, epoch, keyId) };
  const read = record => openHistory(peer, [{ seq: 1, record }]);
  assert.deepEqual((await read(first))[0].record, row(1));
  for (const field of ["id", "iv", "data"]) {
    await assert.rejects(read({ ...first, [field]: other[field] }), /integrity/);
  }
  await assert.rejects(openHistory({ ...peer, epoch: "other" }, [{ seq: 1, record: first }]), /integrity/);
});
