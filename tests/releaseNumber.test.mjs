import assert from "node:assert/strict";
import test from "node:test";
import { githubRequest, listReleases, missingPlatforms, nextBuildNumber, platformFiles, prepareDraft, resolveBuild } from "../truedown/tools/release-number.mjs";
import { publishPlatform } from "../truedown/tools/publish-platform.mjs";

const commit = "a".repeat(40);
const release = (build, draft = false) => ({ id: build, tag_name: `truedown-build-${build}`, draft, prerelease: false });

function repository() {
  const state = { history: [release(78)], assets: [], mutations: [], sha: null };
  state.request = async (path, { method = "GET", json, upload } = {}) => {
    if (method !== "GET") state.mutations.push([method, path]);
    if (path.startsWith("/releases?")) return structuredClone(state.history);
    if (path === "/git/ref/tags/truedown-build-79") return state.sha ? { object: { type: "commit", sha: state.sha } } : null;
    if (method === "POST" && path === "/releases") {
      assert.equal(json.draft, true);
      assert.equal(json.target_commitish, commit);
      state.item = { ...json, id: 123 };
      state.history.push(state.item);
      return structuredClone(state.item);
    }
    if (path === "/releases/123/assets?per_page=100") return structuredClone(state.assets);
    if (method === "DELETE" && path === "/releases/assets/567") {
      state.assets = state.assets.filter(a => a.id !== 567);
      return null;
    }
    if (method === "POST" && path.startsWith("/releases/123/assets?name=")) {
      const name = decodeURIComponent(path.split("=")[1]);
      assert.equal(name, upload);
      assert.ok(!state.assets.some(a => a.name === name));
      const asset = { name, size: 10, digest: "sha256:" + "a".repeat(64), state: "uploaded" };
      state.assets.push(asset);
      return asset;
    }
    if (method === "PATCH" && path === "/releases/123") {
      assert.ok(state.assets.length > 0, "never publish an empty draft");
      if (!json.prerelease) assert.ok(platformFiles(79)["windows-amd64"].every(name => state.assets.some(a => a.name === name)));
      state.sha = commit;
      Object.assign(state.item, json);
      return structuredClone(state.item);
    }
    assert.fail(method + " " + path);
  };
  state.attach = (platform, overrides = {}) => publishPlatform(state.request, {
    build: 79, commit, platform, notes: "Original notes", open: name => name,
    expected: Object.fromEntries(platformFiles(79)[platform].map(name => [name, { size: 10, digest: "sha256:" + "a".repeat(64) }])),
    ...overrides,
  });
  return state;
}

function orders(keys) {
  return keys.length ? keys.flatMap(key => orders(keys.filter(k => k !== key)).map(rest => [key, ...rest])) : [[]];
}

test("every platform order publishes once and appends seven unique validated files", async () => {
  for (const order of orders(Object.keys(platformFiles(79)))) {
    const repo = repository();
    let stable = false;
    for (const platform of order) {
      assert.equal(await repo.attach(platform), 123);
      stable ||= platform === "windows-amd64";
      assert.equal(repo.item.draft, false);
      assert.equal(repo.item.prerelease, !stable);
      assert.equal(repo.history.length, 2);
      assert.ok(repo.item.body.endsWith("Original notes"));
    }
    assert.equal(repo.assets.length, 7);
    const count = repo.mutations.length;
    await repo.attach(order[0]);
    assert.equal(repo.mutations.length, count, "an identical replay must not modify the release");
  }
});

test("historical macOS backfill uses the original commit, ID and assets after newer releases", async () => {
  const repo = repository();
  await repo.attach("windows-amd64");
  await repo.attach("linux-amd64");
  await repo.attach("linux-arm64");
  repo.history.push(release(80));
  const original = structuredClone(repo.assets);
  const plan = await resolveBuild(repo.request, "b".repeat(40), "79");
  assert.deepEqual(plan, { build_number: "79", commit, release_id: 123 });
  assert.deepEqual(await resolveBuild(repo.request, commit), plan);
  assert.deepEqual(await missingPlatforms(repo.request, plan), ["macos-arm64"]);
  assert.deepEqual(await missingPlatforms(repo.request, plan, "linux"), []);
  await repo.attach("macos-arm64", { releaseId: plan.release_id, notes: "New notes" });
  assert.deepEqual(repo.assets.slice(0,6), original);
  assert.ok(repo.item.body.endsWith("Original notes"));
  assert.deepEqual(await missingPlatforms(repo.request, plan, "macos-arm64"), []);
  assert.equal((await resolveBuild(repo.request, "b".repeat(40))).build_number, 81);
});

test("a retry reclaims only an empty starter belonging to the selected platform", async () => {
  const repo = repository();
  await repo.attach("linux-amd64");
  const starter = { name: platformFiles(79)["macos-arm64"][0], id: 567, state: "starter", size: 0 };
  repo.assets.push(starter);
  await repo.attach("linux-arm64");
  assert.ok(repo.assets.includes(starter));
  starter.size = 10;
  await assert.rejects(repo.attach("macos-arm64"), /overwrite/);
  starter.size = 0;
  await repo.attach("macos-arm64");
  assert.equal(repo.assets.length, 3);
  assert.ok(repo.assets.every(a => a.state === "uploaded"));
});

test("backfills reject missing releases, changed tags, wrong IDs and mismatched assets before writing", async () => {
  const repo = repository();
  await assert.rejects(repo.attach("macos-arm64", { releaseId: "123" }), /missing/);
  await assert.rejects(resolveBuild(repo.request, commit, "79"), /published/);
  await assert.rejects(resolveBuild(repo.request, commit, "079"), /numeric/);
  await repo.attach("linux-arm64");
  const count = repo.mutations.length;
  await assert.rejects(repo.attach("macos-arm64", { releaseId: "124" }), /changed/);
  await assert.rejects(repo.attach("macos-arm64", { commit: "b".repeat(40) }), /changed/);
  repo.assets[0].digest = "sha256:" + "c".repeat(64);
  await assert.rejects(repo.attach("linux-arm64"), /overwrite/);
  repo.sha = "b".repeat(40);
  await assert.rejects(repo.attach("macos-arm64"), /Tag differs/);
  await assert.rejects(resolveBuild(repo.request, commit, "79"), /same commit/);
  assert.equal(repo.mutations.length, count);
});

test("failed runs and incomplete drafts do not consume release numbers", () => {
  const history = [release(78), release(76), release(79, true), release(500, true), { tag_name: "kdownloader-v1.5.0-build-900" }];
  assert.equal(nextBuildNumber(history), 79);
  assert.equal(nextBuildNumber(history), 79, "repeated failed attempts reuse the same candidate");
  assert.equal(nextBuildNumber([...history, release(79)]), 80);
  assert.equal(nextBuildNumber([]), 1);
  assert.equal(nextBuildNumber([{ ...release(80), prerelease: true }, release(78)]), 81, "public prereleases own immutable tags too");
  assert.throws(() => nextBuildNumber([release(9999999999999)]), /exhausted/);
  assert.throws(() => nextBuildNumber([{ ...release(78), draft: "false" }]), /identity/);
  assert.throws(() => nextBuildNumber([{ ...release(78), tag_name: "truedown-build-078" }]), /identity/);
});

test("number selection reads every history page and fails closed on API errors", async () => {
  const calls = [];
  const history = await listReleases(async path => {
    calls.push(path);
    return calls.length === 1 ? Array.from({ length: 100 }, (_, i) => release(i + 1)) : [release(300)];
  });
  assert.equal(nextBuildNumber(history), 301);
  assert.deepEqual(calls, ["/releases?per_page=100&page=1", "/releases?per_page=100&page=2"]);
  await assert.rejects(listReleases(async () => { throw new Error("offline"); }), /offline/);
  await assert.rejects(listReleases(async () => ({})), /release list/);
  await assert.rejects(listReleases(async () => Array(100).fill(release(1))), /pagination limit/);
});

test("retry replaces only the unpublished candidate and discards its partial assets", async () => {
  const mutations = [];
  await prepareDraft(async (path, options) => {
    if (path.startsWith("/releases?")) return [release(78), release(79, true), release(80, true)];
    if (path.startsWith("/git/ref/")) { assert.equal(options.allowMissing, true); return null; }
    mutations.push([path, options.method]);
  }, 79, commit);
  assert.deepEqual(mutations, [["/releases/79", "DELETE"]]);
});

test("stale job reruns cannot replace a release published by a newer run", async () => {
  let calls = 0;
  await assert.rejects(prepareDraft(async () => {
    calls++;
    return [release(78), release(79)];
  }, 79, commit), /already published or superseded/);
  assert.equal(calls, 1, "no mutation after a number conflict");
  await assert.rejects(prepareDraft(async () => [release(78)], 80, commit), /superseded/);
});

test("existing tags must resolve to the tested commit before draft cleanup", async () => {
  const check = async (object, annotated = false) => {
    let deleted = false;
    const pending = prepareDraft(async (path, options) => {
      if (path.startsWith("/releases?")) return [release(78), release(79, true)];
      if (path.startsWith("/git/ref/")) return { object: annotated ? { type: "tag", sha: "c".repeat(40) } : object };
      if (path.startsWith("/git/tags/")) return { object };
      if (options?.method === "DELETE") deleted = true;
    }, 79, commit);
    if (object.sha === commit) { await pending; assert.equal(deleted, true); }
    else { await assert.rejects(pending, /different commit/); assert.equal(deleted, false); }
  };
  await check({ type: "commit", sha: commit });
  await check({ type: "commit", sha: commit }, true);
  await check({ type: "commit", sha: "b".repeat(40) });
  await check({ type: "commit", sha: "b".repeat(40) }, true);
});

test("GitHub requests bound responses and never treat permission failures as empty history", async () => {
  const response = value => async (_url, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return value;
  };
  await assert.rejects(githubRequest("owner/repo", "test-token", response(new Response("denied", { status: 403 })))("/releases"), /HTTP 403/);
  assert.equal(await githubRequest("owner/repo", "test-token", response(new Response("missing", { status: 404 })))("/git/ref/tags/x", { allowMissing: true }), null);
  await assert.rejects(githubRequest("owner/repo", "test-token", response(new Response("x".repeat(4 * 1024 * 1024 + 1))))("/releases"), /size limit/);
  assert.deepEqual(await githubRequest("owner/repo", "test-token", response(new Response("[]")))("/releases"), []);
});
