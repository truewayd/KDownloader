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

test("worker authenticates before querying, isolates vaults and paginates idempotent batches", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(await readFile(new URL("../sync-worker/schema.sql", import.meta.url), "utf8"));
  const second = "c".repeat(64);
  const env = {
    DEVICE_KEYS: JSON.stringify({ [hash(token)]: { vault: "test", keyId }, [hash(second)]: { vault: "second", keyId } }),
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return { first: key => stmt.get()[key], bind: (...params) => () => ({ results: stmt.all(...params) }) };
      },
      batch: queries => queries.map(query => query()),
    },
  };
  assert.equal((await worker.fetch(new Request(origin + "/v1/history"), env)).status, 404);
  const send = (body, key = token) => worker.fetch(new Request(origin + "/v2/history", {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  assert.equal((await send(undefined, "x")).status, 401);
  const { epoch } = await (await send()).json();
  const sync = { epoch, keys: await historyKeys(recovery, epoch, keyId) };
  const post = (records, cursor = 0) => send({ records, cursor, epoch, keyId });
  assert.equal((await post([row(1), { ...row(2), source: "invalid" }])).status, 400);
  assert.equal((await post(Array(257).fill(row(0)))).status, 400);
  assert.equal((await send({ records: [], cursor: 0, epoch: "stale", keyId })).status, 409);
  assert.equal((await send({ records: [], cursor: 0, epoch, keyId: hash("bad") })).status, 409);
  assert.deepEqual((await (await post([])).json()).changes, []);
  const rows = Array.from({ length: 256 }, (_, i) => row(i));
  assert.equal((await post(await sealHistory(sync, rows))).status, 200);
  const response = await (await post(await sealHistory(sync, [row(0), { ...row(0), source: "coomerfans" }]))).json();
  assert.equal(response.more, true);
  assert.deepEqual((await openHistory(sync, response.changes)).map(c => c.record), rows);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM history").all()), /userId|postId|coomerfans|kd2-/);
  const next = await (await post([], response.changes.at(-1).seq)).json();
  assert.equal(next.changes.length, 1);
  assert.equal((await openHistory(sync, next.changes))[0].record.source, "coomerfans");
  const other = await (await send(undefined, second)).json();
  const empty = await (await send({ records: [], cursor: 0, epoch: other.epoch, keyId }, second)).json();
  assert.deepEqual(empty.changes, []);
});

test("sync uses only an authorized HTTPS origin and rejects redirects and cookies", async t => {
  globalThis.chrome = { permissions: { contains: async p => p.origins[0] === origin + "/*" } };
  t.after(() => { delete globalThis.chrome; });
  const mock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, origin + "/v2/history");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    return Response.json({ version: 2, epoch: "main.abc", keyId });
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
