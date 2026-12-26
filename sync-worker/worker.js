import { HISTORY_SYNC_LIMIT, HISTORY_SYNC_BYTES } from "../background/constants.js";

const encoder = new TextEncoder();
const insert = `INSERT INTO history (vault, identity, record)
  SELECT ?, json_extract(value,'$.id'), value
  FROM json_each(?) WHERE true
  ON CONFLICT(vault,identity) DO NOTHING`;
const select = "SELECT seq,record FROM history WHERE vault=? AND seq>? ORDER BY seq LIMIT ?";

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
  const { cursor, records, epoch, keyId } = JSON.parse(text + decoder.decode());
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Array.isArray(records)
      || records.length > HISTORY_SYNC_LIMIT) throw Error();
  return { cursor, epoch, keyId, records: records.map(envelope) };
}

export default {
  async fetch(request, env) {
    try {
      const path = new URL(request.url).pathname;
      if (path !== "/v2/history" || !["GET", "POST"].includes(request.method)) return reply(404);
      const access = await authenticate(request, env);
      if (!access) return reply(401);
      const { vault, keyId } = access;
      const db = env.DB;
      const epoch = vault + "." + await db.prepare("SELECT value FROM epoch WHERE id=1").first("value");
      if (request.method === "GET") return reply(200, { version: 2, epoch, keyId });

      const batch = await parseBatch(request).catch(() => null);
      if (!batch) return reply(400);
      if (batch.epoch !== epoch || batch.keyId !== keyId) return reply(409);
      const statements = [];
      if (batch.records.length) statements.push(db.prepare(insert).bind(vault, JSON.stringify(batch.records)));
      statements.push(db.prepare(select).bind(vault, batch.cursor, HISTORY_SYNC_LIMIT + 1));
      const results = await db.batch(statements);
      const changes = [];
      let bytes = 0;
      const rows = results.at(-1).results;
      for (const row of rows) {
        bytes += encoder.encode(row.record).byteLength + 48;
        if (changes.length === HISTORY_SYNC_LIMIT || bytes > HISTORY_SYNC_BYTES) break;
        changes.push({ seq: row.seq, record: JSON.parse(row.record) });
      }
      return reply(200, { version: 2, epoch, keyId, changes, more: changes.length < rows.length });
    } catch {
      return reply(503);
    }
  },
};
