import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const maximumBuild = 9999999999999;

export function nextBuildNumber(releases) {
  let maximum = 0;
  for (const release of releases) {
    if (typeof release?.tag_name !== "string") throw new Error("Invalid release metadata");
    if (!release.tag_name.startsWith("truedown-build-")) continue;
    const match = /^truedown-build-([1-9]\d{0,12})$/.exec(release.tag_name);
    if (!match || typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean") {
      throw new Error("Invalid TrueDown release identity");
    }
    // Public prereleases also own their tags. Only drafts can reuse a number.
    if (!release.draft) maximum = Math.max(maximum, Number(match[1]));
  }
  if (maximum >= maximumBuild) throw new Error("TrueDown build number exhausted");
  return maximum + 1;
}

export async function listReleases(request) {
  const releases = [];
  for (let page = 1; page <= 100; page++) {
    const batch = await request(`/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length > 100) throw new Error("Invalid release list");
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
  throw new Error("Release history exceeds pagination limit");
}

export async function prepareDraft(request, build, commit) {
  if (!/^[1-9]\d{0,12}$/.test(String(build)) || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("Invalid build or commit");
  }
  const releases = await listReleases(request);
  if (Number(build) !== nextBuildNumber(releases)) {
    throw new Error("Release number was already published or superseded; start a fresh workflow run");
  }
  const tag = `truedown-build-${build}`;
  const existing = await tagCommit(request, tag);
  if (existing && existing !== commit) {
    throw new Error("Existing release tag points to a different commit");
  }
  const drafts = releases.filter(release => release.tag_name === tag);
  for (const draft of drafts) {
    if (draft.draft !== true || !Number.isSafeInteger(draft.id) || draft.id <= 0) {
      throw new Error("Refusing to replace a public or invalid release");
    }
  }
  // Remove only this unpublished candidate, including partial/stale assets.
  for (const draft of drafts) await request(`/releases/${draft.id}`, { method: "DELETE" });
}

export async function tagCommit(request, tag) {
  const ref = await request(`/git/ref/tags/${tag}`, { allowMissing: true });
  if (ref === null) return null;
  let object = ref?.object;
  for (let depth = 0; object?.type === "tag" && depth < 4; depth++) {
    if (!/^[a-f0-9]{40}$/.test(object.sha)) throw new Error("Invalid tag object");
    object = (await request(`/git/tags/${object.sha}`)).object;
  }
  if (object?.type !== "commit" || !/^[a-f0-9]{40}$/.test(object.sha)) throw new Error("Invalid release tag");
  return object.sha;
}

export function platformFiles(build) {
  const base = `TrueDown-build-${build}`;
  return {
    "windows-amd64": [`${base}-windows-amd64-setup.exe`, `${base}.zip`, `truedown-update-${build}.json`, `truedown-installer-update-${build}.json`],
    "linux-amd64": [`${base}-linux-amd64.tar.gz`],
    "linux-arm64": [`${base}-linux-arm64.tar.gz`],
    "macos-arm64": [`${base}-macos-arm64.zip`],
  };
}

export async function missingPlatforms(request, plan, selection = "all") {
  const platforms = platformFiles(plan.build_number);
  const selected = Object.keys(platforms).filter(key => selection === "all" || key === selection
    || (selection === "linux" && key.startsWith("linux-")));
  if (!selected.length) throw new Error("Unknown TrueDown platform");
  if (!plan.release_id) return selected;
  const assets = await request(`/releases/${plan.release_id}/assets?per_page=100`);
  if (!Array.isArray(assets)) throw new Error("Invalid release asset list");
  const complete = new Set(assets.filter(a => a.state === "uploaded" && a.size > 0).map(a => a.name));
  return selected.filter(key => !platforms[key].every(name => complete.has(name)));
}

export async function resolveBuild(request, head, requested = "") {
  if (!/^[a-f0-9]{40}$/.test(head) || (requested && !/^[1-9]\d{0,12}$/.test(requested))) {
    throw new Error("Expected a commit SHA and optional numeric TrueDown build");
  }
  const history = await listReleases(request);
  const next = nextBuildNumber(history);
  // A full rerun of a partially published commit must reuse its original number.
  const existing = history.filter(r => !r.draft && (requested
    ? r.tag_name === `truedown-build-${requested}`
    : r.tag_name.startsWith("truedown-build-") && r.target_commitish === head));
  if (!requested && !existing.length) return { build_number: next, commit: head, release_id: "" };
  if (existing.length !== 1) throw new Error("Expected one published TrueDown release");
  const release = existing[0];
  const commit = await tagCommit(request, release.tag_name);
  if (!commit || commit !== release.target_commitish || !Number.isSafeInteger(release.id) || release.id <= 0) {
    throw new Error("Published release and tag must identify the same commit");
  }
  return { build_number: release.tag_name.slice("truedown-build-".length), commit, release_id: release.id };
}

export function githubRequest(repository, token, fetcher = fetch) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || "") || !token) {
    throw new Error("A repository and GitHub token are required");
  }
  return async (path, { method = "GET", allowMissing = false, json, upload } = {}) => {
    const host = upload ? "uploads.github.com" : "api.github.com";
    const response = await fetcher(`https://${host}/repos/${repository}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(upload ? 600000 : 30000),
      body: upload ?? JSON.stringify(json),
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": "TrueDown/release-number",
        "Content-Type": upload ? "application/octet-stream" : "application/json" },
    });
    if (allowMissing && response.status === 404) { await response.body?.cancel(); return null; }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub release request failed: HTTP ${response.status}`); }
    if (response.status === 204) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error("GitHub response exceeds size limit");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
}

async function main() {
  const request = githubRequest(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN);
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "resolve" && !args.length && process.env.GITHUB_OUTPUT) {
    const plan = await resolveBuild(request, process.env.GITHUB_SHA, process.env.REQUESTED_BUILD);
    const targets = await missingPlatforms(request, plan, process.env.REQUESTED_PLATFORM || "all");
    plan.platforms = JSON.stringify(targets);
    console.log("Platforms to build:", plan.platforms);
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join(""));
    console.log(`${plan.release_id ? "Resume" : "Candidate"} TrueDown build ${plan.build_number} at ${plan.commit}`);
  } else throw new Error("Usage: release-number.mjs resolve");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
