(function () {
  "use strict";

  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  const toBytes = value => Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
  const base64url = bytes => btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

  function validate(origin, token, recovery) {
    if (!/^kd2-[a-f0-9]{64}$/.test(recovery)) throw Error("key");
    if (!/^[a-f0-9]{64}$/.test(token) || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(origin) || origin.length > 256) {
      throw Error("invalid");
    }
    let url;
    try { url = new URL(origin); } catch { throw Error("invalid"); }
    if (url.origin !== origin.toLowerCase().replace(/\/$/, "") ||
        url.hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw Error("invalid");
    }
    return { origin: url.origin, token, recovery };
  }

  // The checksum detects copying errors. The code itself is a credential.
  async function checksum(payload) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", payload), 0, 8);
  }

  async function encode(config) {
    const { origin, token, recovery } = validate(config.origin, config.token, config.recovery);
    const payload = Uint8Array.of(1, ...toBytes(token), ...toBytes(recovery.slice(4)),
      ...new TextEncoder().encode(origin.slice(8)));
    return "kdr-" + base64url(Uint8Array.of(...payload, ...await checksum(payload)));
  }

  async function decode(code) {
    try {
      if (typeof code !== "string" || !/^kdr-[A-Za-z0-9_-]{99,428}$/.test(code)) throw Error();
      const body = code.slice(4);
      const bytes = Uint8Array.from(atob(body.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
      const payload = bytes.subarray(0, -8);
      if (bytes[0] !== 1 || base64url(bytes) !== body || hex(await checksum(payload)) !== hex(bytes.slice(-8))) {
        throw Error();
      }
      const host = String.fromCharCode(...payload.subarray(65));
      if (!/^[a-z0-9.-]+$/.test(host)) throw Error();
      return validate("https://" + host, hex(payload.slice(1, 33)), "kd2-" + hex(payload.slice(33, 65)));
    } catch {
      throw Error("code");
    }
  }

  globalThis.KDRelayCode = Object.freeze({ validate, encode, decode });
})();
