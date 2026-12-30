import { HISTORY_SYNC_LIMIT, HISTORY_SYNC_BYTES } from "./limits.js";

const encoder = new TextEncoder();
const highWater = "SELECT coalesce(max(seq),0) AS tip FROM history WHERE vault=?";
const stateSql = "SELECT value,tip FROM epoch CROSS JOIN (" + highWater + ") WHERE id=1";
const summarySql = `SELECT value,head.tip,cache.tip AS cachedTip,cache.hashes
  FROM epoch CROSS JOIN (${highWater}) AS head
  LEFT JOIN relay_manifest AS cache ON cache.vault=? WHERE epoch.id=1`;
// Verify the pre-write tip in the same D1 transaction as the upload. An invalid
// cursor must not become valid by advancing the tip with its own records.
const insert = `INSERT INTO history (vault, sender, identity, record)
  SELECT ?, ?, json_extract(value,'$.id'), value
  FROM json_each(?) WHERE EXISTS (
    SELECT 1 FROM epoch WHERE id=1 AND ? = ? || '.' || epoch.value AND ? <= (${highWater})
  )
  ON CONFLICT(vault,identity) DO NOTHING`;
// Bound D1 transfer even when every envelope is near the individual size limit.
// Include one extra row so the client can distinguish a truncated page.
const bounded = filter => `WITH candidates AS (
    SELECT seq,length(record)+48 AS bytes FROM history WHERE ${filter} ORDER BY seq LIMIT ?
  ), sizes AS (
    SELECT seq,sum(bytes) OVER (ORDER BY seq) - bytes AS preceding FROM candidates
  )
  SELECT seq,record FROM history WHERE seq IN (SELECT seq FROM sizes WHERE preceding<=?) ORDER BY seq`;
// The left join carries the checkpoint even on an idle pull or a page
// containing only this device's uploads.
const pull = `SELECT head.value,head.tip,peer.seq,peer.record
  FROM (${stateSql}) AS head
  LEFT JOIN (${bounded("vault=? AND seq>? AND sender IS NOT ?")}) AS peer ON true
  ORDER BY peer.seq`;
const byId = bounded("vault=? AND seq<=? AND identity IN (SELECT value FROM json_each(?))");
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
  if (!request.body || !/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type")) ||
      Number(request.headers.get("Content-Length")) > HISTORY_SYNC_BYTES + 1024) throw Error();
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
  if (op !== "sync" || !validCursor(cursor) || typeof sender !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sender) ||
      !Array.isArray(records) || records.length > HISTORY_SYNC_LIMIT) throw Error();
  return { ...body, records: records.map(envelope) };
}

async function query(db, sql, ...args) {
  return (await db.batch([db.prepare(sql).bind(...args)]))[0].results;
}

// Fixed snapshots let concurrent writers continue without changing a page boundary.
function identityQuery(db, vault, tip, buckets, after) {
  return db.prepare(`SELECT identity FROM history
    WHERE vault=? AND substr(identity,1,2) IN (SELECT value FROM json_each(?))
      AND identity>? AND seq<=? ORDER BY substr(identity,1,2),identity LIMIT ?`)
    .bind(vault, JSON.stringify(buckets.filter(b => b >= after.slice(0, 2))), after, tip, idLimit + 1);
}

function identityPage(rows) {
  return { ids: rows.slice(0, idLimit).map(row => row.identity), more: rows.length > idLimit };
}

async function summary(db, vault, { tip, cachedTip, hashes: cachedHashes }) {
  const base = cachedTip !== null && cachedTip <= tip ? cachedTip : 0;
  const hashes = base ? JSON.parse(cachedHashes) : {};
  if (base === tip) return hashes;
  const dirty = await query(db, `SELECT DISTINCT substr(identity,1,2) AS bucket
    FROM history INDEXED BY history_pull WHERE vault=? AND seq>? AND seq<=?`, vault, base, tip);
  const buckets = dirty.map(row => row.bucket);
  let after = "", bucket = "", ids = [];
  async function flush() {
    if (!bucket) return;
    const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(ids.join("")));
    hashes[bucket] = Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
    ids = [];
  }
  for (;;) {
    const [result] = await db.batch([identityQuery(db, vault, tip, buckets, after)]);
    const page = identityPage(result.results);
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

function exchange(db, vault, batch) {
  if (batch?.op === "summary") return [db.prepare(summarySql).bind(vault, vault)];
  if (batch?.op === "sync") {
    const statements = [];
    if (batch.records.length) {
      statements.push(db.prepare(insert).bind(vault, batch.sender, JSON.stringify(batch.records),
        batch.epoch, vault, batch.cursor, vault));
    }
    statements.push(db.prepare(pull).bind(vault, vault, batch.cursor, batch.sender, HISTORY_SYNC_LIMIT + 1, HISTORY_SYNC_BYTES));
    return statements;
  }
  const state = db.prepare(stateSql).bind(vault);
  if (!batch) return [state];
  const rows = batch.op === "ids" ? identityQuery(db, vault, batch.tip, batch.buckets, batch.after)
    : db.prepare(byId).bind(vault, batch.tip, JSON.stringify(batch.ids), HISTORY_SYNC_LIMIT, HISTORY_SYNC_BYTES);
  return [rows, state];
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
      let batch;
      if (request.method === "POST") {
        batch = await parseBatch(request).catch(() => null);
        if (!batch) return reply(400);
        if (batch.keyId !== keyId || typeof batch.epoch !== "string" || !batch.epoch.startsWith(vault + ".")) return reply(409);
      }
      const results = await db.batch(exchange(db, vault, batch));
      const state = results.at(-1).results[0];
      const epoch = vault + "." + state.value;
      const result = { version: 3, epoch, keyId };
      if (!batch) return reply(200, { ...result, tip: state.tip });
      if (batch.epoch !== epoch) return reply(409);
      if (batch.op === "summary") {
        return reply(200, { ...result, tip: state.tip, hashes: await summary(db, vault, state) });
      }
      if ((batch.op === "sync" ? batch.cursor : batch.tip) > state.tip) return reply(409);
      if (batch.op === "sync") {
        const data = page(state.seq === null ? [] : results.at(-1).results);
        const cursor = data.more ? data.changes.at(-1).seq : state.tip;
        return reply(200, { ...result, ...data, cursor });
      }
      const rows = results[0].results;
      if (batch.op === "ids") return reply(200, { ...result, ...identityPage(rows) });
      const data = page(rows);
      if (!data.more && rows.length !== batch.ids.length) return reply(409);
      return reply(200, { ...result, ...data });
    } catch {
      return reply(503);
    }
  },
};
