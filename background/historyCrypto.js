// Recovery keys are random 256-bit values, never user passwords.
const utf8 = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");

function base64(bytes) {
  const array = new Uint8Array(bytes);
  let text = "";
  for (let i = 0; i < array.length; i += 8192) {
    text += String.fromCharCode(...array.subarray(i, i + 8192));
  }
  return btoa(text);
}

function decode(value) {
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  if (base64(bytes) !== value) throw Error("integrity");
  return bytes;
}

export async function historyKeys(recovery, epoch, expected) {
  if (typeof recovery !== "string" || !/^kd2-[a-f0-9]{64}$/.test(recovery)) throw Error("key");
  const keyId = hex(await crypto.subtle.digest("SHA-256", utf8.encode("KDownloader/v2/key/" + recovery)));
  if (keyId !== expected) throw Error("key");
  const raw = Uint8Array.from(recovery.slice(4).match(/../g), byte => parseInt(byte, 16));
  const root = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const derive = (name, algorithm, usages) => crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8.encode(epoch), info: utf8.encode("KDownloader/v2/" + name) },
    root, algorithm, false, usages
  );
  const encryption = await derive("records", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);
  const identity = await derive("identity", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]);
  return { keyId, encryption, identity };
}

export async function historyIdentity(keys, tuple) {
  return hex(await crypto.subtle.sign("HMAC", keys.identity, utf8.encode(JSON.stringify(tuple))));
}

function identityOf(keys, row) {
  return historyIdentity(keys, [row.source, row.service, row.userId, row.postId]);
}

export async function bucketDigest(ids) {
  return hex(await crypto.subtle.digest("SHA-256", utf8.encode(ids.sort().join(""))));
}

function algorithm(epoch, id, iv) {
  return { name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify(["history", 2, epoch, id])) };
}

export async function sealHistory({ keys, epoch }, records) {
  return Promise.all(records.map(async row => {
    const id = await identityOf(keys, row);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(algorithm(epoch, id, iv), keys.encryption, utf8.encode(JSON.stringify(row)));
    return { id, iv: base64(iv), data: base64(data) };
  }));
}

export async function openHistory({ keys, epoch }, changes) {
  try {
    return await Promise.all(changes.map(async ({ seq, record: { id, iv, data } }) => {
      const nonce = decode(iv);
      if (nonce.length !== 12 || !/^[a-f0-9]{64}$/.test(id)) throw Error();
      const bytes = await crypto.subtle.decrypt(algorithm(epoch, id, nonce), keys.encryption, decode(data));
      const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (await identityOf(keys, record) !== id) throw Error();
      return { seq, record };
    }));
  } catch {
    throw Error("integrity");
  }
}
