import { HISTORY_SYNC_LIMIT, HISTORY_SYNC_BYTES } from "./limits.js";

const encoder = new TextEncoder();
const insert = `INSERT INTO history (vault, sender, identity, record)
  SELECT ?, ?, json_extract(value,'$.id'), value
  FROM json_each(?) WHERE true
  ON CONFLICT(vault,identity) DO NOTHING`;
// Bound D1 transfer even when every envelope is near the individual size limit.
// Include one extra row so the client can distinguish a truncated page.
const bounded = filter => `WITH candidates AS (
    SELECT seq,length(record)+48 AS bytes FROM history WHERE ${filter} ORDER BY seq LIMIT ?
  ), sizes AS (
    SELECT seq,sum(bytes) OVER (ORDER BY seq) - bytes AS preceding FROM candidates
  )
  SELECT seq,record FROM history WHERE seq IN (SELECT seq FROM sizes WHERE preceding<=?) ORDER BY seq`;
const select = bounded("vault=? AND seq>? AND sender IS NOT ?");
const byId = bounded("vault=? AND seq<=? AND identity IN (SELECT value FROM json_each(?))");
const highWater = "SELECT coalesce(max(seq),0) AS tip FROM history WHERE vault=?";
const idPattern = /^[0-9a-f]{64}$/;
const validCursor = n => Number.isSafeInteger(n) && n >= 0;
const idLimit = 4096;

function reply(status, data = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function authenticate(request, env) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization"));
  if (!match || !env.DEVICE_KEYS) return null;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(match[1]));
  const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  const access = JSON.parse(env.DEVICE_KEYS)[hash];
  return typeof access?.vault === "string" && /^[a-z0-9-]{1,48}$/.test(access.vault)
    && /^[a-f0-9]{64}$/.test(access.keyId) ? access : null;
}

function envelope(row) {
  const { id, iv, data } = row;
  if (Object.keys(row).length !== 3 || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) ||
      typeof iv !== "string" || !/^[A-Za-z0-9+/]{16}$/.test(iv) ||
      typeof data !== "string" || data.length < 24 || data.length > 128 * 1024 ||
      data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw Error();
  return { id, iv, data };
}

async function parseBatch(request) {
  if (!request.body || !/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type"))) throw Error();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > HISTORY_SYNC_BYTES + 1024) {
      await reader.cancel();
      throw Error();
    }
    text += decoder.decode(value, { stream: true });
  }
  const body = JSON.parse(text + decoder.decode());
  const { op, cursor, sender, records, tip, buckets, after, ids } = body;
  if (op === "summary") return body;
  if (op === "ids") {
    if (!validCursor(tip) || !Array.isArray(buckets) || !buckets.length || buckets.length > 256 ||
        buckets.some(b => typeof b !== "string" || !/^[a-f0-9]{2}$/.test(b)) ||
        typeof after !== "string" || (after && !idPattern.test(after))) throw Error();
    return body;
  }
  if (op === "fetch") {
    if (!validCursor(tip) || !Array.isArray(ids) || !ids.length || ids.length > HISTORY_SYNC_LIMIT ||
        ids.some(id => typeof id !== "string" || !idPattern.test(id)) || new Set(ids).size !== ids.length) throw Error();
    return body;
  }
  if (op !== "sync" || !validCursor(cursor) || typeof sender !== "string" || !/^[a-f0-9-]{36}$/.test(sender) ||
      !Array.isArray(records) || records.length > HISTORY_SYNC_LIMIT) throw Error();
  return { ...body, records: records.map(envelope) };
}

async function query(db, sql, ...args) {
  return (await db.batch([db.prepare(sql).bind(...args)]))[0].results;
}

// Fixed snapshots let concurrent writers continue without changing a page boundary.
async function identities(db, vault, tip, buckets, after) {
  const rows = await query(db, `SELECT identity FROM history
    WHERE vault=? AND substr(identity,1,2) IN (SELECT value FROM json_each(?))
      AND identity>? AND seq<=? ORDER BY substr(identity,1,2),identity LIMIT ?`,
    vault, JSON.stringify(buckets.filter(b => b >= after.slice(0, 2))), after, tip, idLimit + 1);
  return { ids: rows.slice(0, idLimit).map(row => row.identity), more: rows.length > idLimit };
}

async function summary(db, vault, tip) {
  const [cache] = await query(db, "SELECT tip,hashes FROM relay_manifest WHERE vault=?", vault);
  const base = cache && cache.tip <= tip ? cache : { tip: 0, hashes: "{}" };
  const hashes = JSON.parse(base.hashes);
  if (base.tip === tip) return hashes;
  const dirty = await query(db, `SELECT DISTINCT substr(identity,1,2) AS bucket
    FROM history INDEXED BY history_pull WHERE vault=? AND seq>? AND seq<=?`, vault, base.tip, tip);
  const buckets = dirty.map(row => row.bucket);
  let after = "", bucket = "", ids = [];
  async function flush() {
    if (!bucket) return;
    const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(ids.join("")));
    hashes[bucket] = Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
    ids = [];
  }
  for (;;) {
    const page = await identities(db, vault, tip, buckets, after);
    for (const id of page.ids) {
      if (bucket !== id.slice(0, 2)) {
        await flush();
        bucket = id.slice(0, 2);
      }
      ids.push(id);
    }
    if (!page.more) break;
    after = page.ids.at(-1);
  }
  await flush();
  await query(db, `INSERT INTO relay_manifest VALUES(?,?,?)
    ON CONFLICT(vault) DO UPDATE SET tip=excluded.tip,hashes=excluded.hashes
    WHERE relay_manifest.tip < excluded.tip`, vault, tip, JSON.stringify(hashes));
  return hashes;
}

function page(rows) {
  const changes = [];
  let bytes = 0;
  for (const row of rows) {
    bytes += row.record.length + 48;
    if (changes.length === HISTORY_SYNC_LIMIT || bytes > HISTORY_SYNC_BYTES) break;
    changes.push({ seq: row.seq, record: JSON.parse(row.record) });
  }
  return { changes, more: changes.length < rows.length };
}

export default {
  async fetch(request, env) {
    try {
      const path = new URL(request.url).pathname;
      if (path !== "/v3/history" || !["GET", "POST"].includes(request.method)) return reply(404);
      const access = await authenticate(request, env);
      if (!access) return reply(401);
      const { vault, keyId } = access;
      const db = env.DB;
      const [state] = await query(db, "SELECT value,tip FROM epoch CROSS JOIN (" + highWater + ") WHERE id=1", vault);
      const epoch = vault + "." + state.value;
      const result = { version: 3, epoch, keyId };
      if (request.method === "GET") return reply(200, { ...result, tip: state.tip });

      const batch = await parseBatch(request).catch(() => null);
      if (!batch) return reply(400);
      if (batch.epoch !== epoch || batch.keyId !== keyId) return reply(409);
      if (batch.op === "summary") {
        return reply(200, { ...result, tip: state.tip, hashes: await summary(db, vault, state.tip) });
      }
      if (batch.tip > state.tip || batch.cursor > state.tip) return reply(409);
      if (batch.op === "ids") {
        return reply(200, { ...result, ...await identities(db, vault, batch.tip, batch.buckets, batch.after) });
      }
      if (batch.op === "fetch") {
        const rows = await query(db, byId, vault, batch.tip, JSON.stringify(batch.ids), HISTORY_SYNC_LIMIT, HISTORY_SYNC_BYTES);
        const data = page(rows);
        if (!data.more && rows.length !== batch.ids.length) return reply(409);
        return reply(200, { ...result, ...data });
      }
      if (!batch.records.length && batch.cursor === state.tip) {
        return reply(200, { ...result, changes: [], more: false, cursor: state.tip });
      }
      const statements = [];
      if (batch.records.length) statements.push(db.prepare(insert).bind(vault, batch.sender, JSON.stringify(batch.records)));
      statements.push(db.prepare(select).bind(vault, batch.cursor, batch.sender, HISTORY_SYNC_LIMIT + 1, HISTORY_SYNC_BYTES));
      statements.push(db.prepare(highWater).bind(vault));
      const results = await db.batch(statements);
      const { changes, more } = page(results.at(-2).results);
      const cursor = more ? changes.at(-1).seq : results.at(-1).results[0].tip;
      return reply(200, { ...result, changes, more, cursor });
    } catch {
      return reply(503);
    }
  },
};
