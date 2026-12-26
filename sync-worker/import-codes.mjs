// Offline packaging for credentials created by provision.mjs.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";

function relayHost(value) {
  if (!value || value.length > 256 || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(value)) throw Error("Invalid Relay URL");
  const url = new URL(value);
  if (url.origin !== value.toLowerCase().replace(/\/$/, "") ||
      url.hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw Error("Invalid Relay host");
  }
  return url.hostname;
}

export function encodeDeviceCode(origin, token, recovery) {
  const host = relayHost(origin);
  if (!/^kd2-[a-f0-9]{64}$/.test(recovery) || !/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid credentials");
  const payload = Buffer.concat([Buffer.from([1]), Buffer.from(token + recovery.slice(4), "hex"), Buffer.from(host)]);
  const checksum = createHash("sha256").update(payload).digest().subarray(0, 8);
  return "kdr-" + Buffer.concat([payload, checksum]).toString("base64url");
}

function createCodes(directory, origin) {
  const root = existsSync(resolve(import.meta.dirname, "../background/db.js"))
    ? resolve(import.meta.dirname, "..") : import.meta.dirname;
  const rel = relative(root, directory);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw Error("Use a private directory outside the repository");
  const read = name => {
    const file = resolve(directory, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 128) throw Error("Invalid credential file");
    return readFileSync(file, "utf8").trim();
  };
  const recovery = read("recovery-key.txt");
  const tokens = [read("device-1.txt"), read("device-2.txt")];
  if (tokens[0] === tokens[1]) throw Error("Duplicate device credentials");
  const codes = tokens.map(token => encodeDeviceCode(origin, token, recovery));
  const outputs = tokens.map((_, i) => resolve(directory, `device-${i + 1}-kdr.txt`));
  if (outputs.some(file => existsSync(file))) throw Error("Import codes already exist");
  for (const [i, code] of codes.entries()) {
    writeFileSync(outputs[i], code, { flag: "wx", mode: 0o600 });
  }
}

if (import.meta.main) {
  try {
    createCodes(realpathSync(process.argv[2]), process.argv[3]);
    console.log("Created device-1-kdr.txt and device-2-kdr.txt. Keep each code private.");
  } catch {
    console.error("Check the private credential directory and Relay HTTPS origin. Existing codes are never overwritten.");
    process.exitCode = 1;
  }
}
