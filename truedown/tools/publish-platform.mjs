import { createHash } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { appendFile, readFile, readdir, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { githubRequest, listReleases, platformFiles, prepareDraft, tagCommit } from "./release-number.mjs";

function checkRelease(release, tag, commit, id) {
  if (!Number.isSafeInteger(release?.id) || release.id <= 0 || (id && String(release.id) !== String(id)) ||
      release.tag_name !== tag || release.target_commitish !== commit ||
      typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean") {
    throw new Error("Release ID, tag or source commit changed");
  }
}

function checkAssets(assets, allowed, expected, complete) {
  if (!Array.isArray(assets)) throw new Error("Missing release assets");
  const seen = new Map();
  for (const asset of assets) {
    if (!allowed.has(asset.name) || seen.has(asset.name)) throw new Error("Unexpected or duplicate release asset");
    seen.set(asset.name, asset);
    const local = expected[asset.name];
    if (!local) continue;
    if (!complete && asset.state === "starter" && asset.size === 0 && Number.isSafeInteger(asset.id) && asset.id > 0) continue;
    if (asset.state !== "uploaded" || asset.size !== local.size || asset.digest !== local.digest) {
      throw new Error(`Refusing to overwrite conflicting release asset: ${asset.name}`);
    }
  }
  if (complete && Object.keys(expected).some(name => !seen.has(name))) throw new Error("Platform upload incomplete");
  return seen;
}

// Only the serialized writer has contents:write. Package jobs never receive that permission.
export async function publishPlatform(request, { build, commit, releaseId, platform, notes, expected, open }) {
  const files = platformFiles(build);
  if (!/^[1-9]\d{0,12}$/.test(String(build)) || !/^[a-f0-9]{40}$/.test(commit) ||
      !Object.hasOwn(files, platform) || files[platform].length !== Object.keys(expected).length ||
      !files[platform].every(name => Object.hasOwn(expected, name))) throw new Error("Invalid platform or release identity");
  const tag = `truedown-build-${build}`;
  const windows = platform === "windows-amd64";
  const history = await listReleases(request);
  const matches = history.filter(r => r.tag_name === tag && !r.draft);
  if (matches.length > 1 || (!matches.length && releaseId)) throw new Error("Original release is missing or ambiguous");
  let release = matches[0];
  if (release) {
    checkRelease(release, tag, commit, releaseId);
    if (await tagCommit(request, tag) !== commit) throw new Error("Tag differs from tested commit");
  } else {
    await prepareDraft(request, build, commit);
    release = await request("/releases", { method: "POST", json: {
      tag_name: tag, target_commitish: commit, name: `TrueDown ${tag}`, body: notes,
      draft: true, prerelease: !windows, generate_release_notes: false,
    } });
    checkRelease(release, tag, commit);
    if (!release.draft) throw new Error("Expected a private draft");
  }

  const url = `/releases/${release.id}`;
  const allowed = new Set(Object.values(files).flat());
  const assets = () => request(`${url}/assets?per_page=100`);
  const before = await assets();
  const present = checkAssets(before, allowed, expected, false);
  for (const name of files[platform]) {
    const prior = present.get(name);
    if (prior?.state === "uploaded") continue;
    // A failed transfer can reserve the name with an empty starter.
    if (prior) await request(`/releases/assets/${prior.id}`, { method: "DELETE" });
    await request(`${url}/assets?name=${encodeURIComponent(name)}`, { method: "POST", upload: await open(name) });
  }
  checkAssets(await assets(), allowed, expected, true);

  // Older Windows clients select the highest stable tag before looking for update files.
  // Unix packages are public immediately, but only the verified Windows set enables updates.
  if (release.draft || (windows && release.prerelease)) {
    const changes = { draft: false, prerelease: !windows };
    if (windows) {
      const installer = files[platform][0];
      const link = `https://github.com/truewayd/KDownloader/releases/download/${tag}/${installer}`;
      changes.body = `[Windows installer (${installer})](${link})\n\n${release.body || notes}`;
      const newer = history.some(r => !r.draft && !r.prerelease && /^truedown-build-\d+$/.test(r.tag_name)
        && Number(r.tag_name.split("-").at(-1)) > Number(build));
      if (newer) changes.make_latest = "false";
    }
    const published = await request(url, { method: "PATCH", json: changes });
    checkRelease(published, tag, commit, release.id);
    if (published.draft || published.prerelease !== !windows) throw new Error("Release visibility did not change");
  }
  if (await tagCommit(request, tag) !== commit) throw new Error("Published tag differs from tested commit");
  return release.id;
}

async function main() {
  const { GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT, BUILD_NUMBER, SOURCE_COMMIT, RELEASE_ID, PLATFORM } = process.env;
  const request = githubRequest(GITHUB_REPOSITORY, GH_TOKEN);
  const expected = {};
  for (const name of await readdir("release-assets")) {
    const file = `release-assets/${name}`;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    expected[name] = { size: (await stat(file)).size, digest: `sha256:${hash.digest("hex")}` };
  }
  const id = await publishPlatform(request, {
    build: BUILD_NUMBER, commit: SOURCE_COMMIT, releaseId: RELEASE_ID, platform: PLATFORM,
    notes: await readFile("release-notes.md", "utf8"), expected, open: name => openAsBlob(`release-assets/${name}`),
  });
  await appendFile(GITHUB_OUTPUT, `release_id=${id}\nreceipt=${JSON.stringify(expected)}\n`);
  console.log(`Verified ${PLATFORM} on release ${id} for ${SOURCE_COMMIT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
