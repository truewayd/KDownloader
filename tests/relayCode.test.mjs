import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { encodeDeviceCode } from "../sync-worker/import-codes.mjs";
import "../shared/relay-code.js";

const { encode, decode } = globalThis.KDRelayCode;
const origin = "https://relay.example.com";
const token = "01fe".repeat(16);
const recovery = "kd2-" + "ba98".repeat(16);

test("offline and settings import codes are interchangeable for separate devices", async () => {
  for (const device of [token, "0".repeat(64), "f".repeat(64)]) {
    const config = { origin, token: device, recovery };
    const code = encodeDeviceCode(origin.toUpperCase() + "/", device, recovery);
    assert.match(code, /^kdr-[a-zA-Z0-9_-]+$/);
    assert.equal(await encode(config), code);
    assert.deepEqual(await decode(code), config);
  }
});

test("reject invalid credentials and unsafe origins even with a matching checksum", async () => {
  const raw = (version, host) => {
    const data = Buffer.concat([Buffer.from([version]), Buffer.alloc(64), Buffer.from(host)]);
    return "kdr-" + Buffer.concat([data, createHash("sha256").update(data).digest().subarray(0, 8)]).toString("base64url");
  };
  await assert.rejects(decode(raw(2, "example.org")), /^Error: code$/);
  for (const host of ["", "*", "a@b", "a:443", "a/b", "a#b", "a?b", "a..b", "0x7f000001", "a\\b", "-abc", "a".repeat(249)]) {
    await assert.rejects(decode(raw(1, host)), /^Error: code$/);
    assert.throws(() => encodeDeviceCode("https://" + host, token, recovery));
  }
  for (const config of [{ origin: "http://example.org" }, { recovery: token }, { token: "x" }]) {
    await assert.rejects(encode({ origin, token, recovery, ...config }));
  }
});

test("corrupt and truncated codes never appear in decoder errors", async () => {
  const code = await encode({ origin, token, recovery });
  for (const invalid of [code.slice(1), code.slice(0, -1), code + "=", code + "a".repeat(400),
    code.slice(0, 34) + (code[34] === "x" ? "y" : "x") + code.slice(35)]) {
    await assert.rejects(decode(invalid), /^Error: code$/);
  }
});

test("a late preview cannot replace a newer Relay address or authorize edited input", async () => {
  const source = await readFile(new URL("../settings.js", import.meta.url), "utf8");
  const controls = {
    "relay-code": { value: "first", removeAttribute() {}, setAttribute() {} },
    "relay-code-preview": { dataset: {} }, "cloud-connect": {},
  };
  const resolvers = {};
  const context = vm.createContext({
    $: id => controls[id], t: (_, args) => args[0],
    previewRevision: 0, relayPreview: null, relayEntry: "code",
    KDRelayCode: { decode: code => new Promise(resolve => { resolvers[code] = resolve; }) },
  });
  vm.runInContext(source.slice(source.indexOf("async function previewRelayCode"), source.indexOf("async function copyRelayCode")), context);
  const first = context.previewRelayCode();
  controls["relay-code"].value = "second";
  const second = context.previewRelayCode();
  assert.equal(controls["cloud-connect"].disabled, true);
  resolvers.second({ origin });
  await second;
  resolvers.first({ origin: "https://stale.example.org" });
  await first;
  assert.equal(controls["relay-code-preview"].textContent, origin);
  assert.equal(context.relayConfig().origin, origin);
  controls["relay-code"].value = "edited";
  assert.throws(() => context.relayConfig(), /code/);
});
