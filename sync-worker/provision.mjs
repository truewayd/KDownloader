// Run outside the checkout. Never put device tokens or recovery keys in Wrangler.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";

const directory = process.argv[2] && resolve(process.argv[2]);
const rel = directory && relative(resolve(import.meta.dirname, ".."), directory);
if (!directory || (!isAbsolute(rel) && !rel.startsWith(".."))) {
  throw Error("Pass an existing private directory outside the repository.");
}
const files = ["device-1.txt", "device-2.txt", "recovery-key.txt", "bindings.json"];
if (files.some(file => existsSync(resolve(directory, file)))) throw Error("Use a new directory.");
const write = (file, data) => writeFileSync(resolve(directory, file), data, { flag: "wx", mode: 0o600 });
const hash = data => createHash("sha256").update(data).digest("hex");
const random = () => randomBytes(32).toString("hex");
const recovery = "kd2-" + random();
const keyId = hash("KDownloader/v2/key/" + recovery);
write("recovery-key.txt", recovery);
const devices = {};
for (const name of files.slice(0, 2)) {
  const token = random();
  write(name, token);
  devices[hash(token)] = { vault: "main", keyId };
}
write("bindings.json", JSON.stringify({ DEVICE_KEYS: JSON.stringify(devices) }));
console.log("Created two device tokens, a recovery key and the Worker bindings file.");
