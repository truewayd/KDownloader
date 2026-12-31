import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (relativePath) => readFile(path.join(root, relativePath), "utf8");
const run = promisify(execFile);

async function temporaryDirectory(prefix) {
  // macOS exposes temporary storage through /var -> /private/var. Resolve only
  // the fixture root; links deliberately created inside it must still fail.
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

async function unlinkIfPresent(linkPath) {
  try {
    await unlink(linkPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function assertBuildRejectsBeforeCompilation(command, args) {
  try {
    await run(command, args);
    assert.fail("unsafe build path should be rejected");
  } catch (error) {
    assert.match(
      String(error?.stderr || error?.message || error),
      /reparse point|symbolic link|junction/i,
    );
    assert.doesNotMatch(String(error?.stdout || ""), /Building\.\.\./);
  }
}

function workflowPaths(source) {
  const block = source.match(/paths:\s*\r?\n([\s\S]*?)\s+workflow_dispatch:/);
  assert.ok(block, "workflow must define push path filters");
  return [...block[1].matchAll(/-\s+"([^"]+)"/g)].map((match) => match[1]);
}

function actionReferences(source) {
  return [...source.matchAll(/^\s*uses:\s*([^\s#]+)(?:\s+#\s*(.+))?$/gm)].map((match) => ({
    reference: match[1],
    version: match[2],
  }));
}

test("Windows NEXT media setup retries bounded failures and requires both oracle tools", async () => {
  for (const file of [
    ".github/workflows/publish-truedown.yml",
    ".github/workflows/test-cross-platform.yml",
  ]) {
    const source = await read(file);
    const section = source.split("- name: Prepare media test oracle")[1]?.split("- name: Accept reviewed NEXT engine")[0];
    assert.ok(section, file);
    assert.match(section, /run: \.\/tools\/prepare-media-oracle\.ps1/);
  }
  const oracle = await read("tools/prepare-media-oracle.ps1");
  assert.doesNotMatch(oracle, /choco install|latest/);
  assert.match(oracle, /60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba/);
  const directory = await temporaryDirectory("truedown-media-oracle-");
  try {
  for (const scenario of ["installed", "failed", "partial", "checksum"]) {
    const { stdout } = await run("pwsh", ["-NoProfile", "-Command", `
      $env:RUNNER_TOOL_CACHE = '${directory.replaceAll("'", "''")}'
      $global:oracleAttempts = 0
      $global:oracleSleeps = 0
      $global:oracleReady = '${scenario}' -eq 'installed'
      $global:oracleFailed = $false
      function Get-Command {
        param([string]$Name, [string]$ErrorAction)
        if ($global:oracleReady -or ('${scenario}' -eq 'partial' -and $Name -eq 'ffmpeg')) {
          return [pscustomobject]@{ Name = $Name }
        }
      }
      function Invoke-WebRequest {
        $global:oracleAttempts++
        if ('${scenario}' -ne 'checksum') { throw 'download unavailable' }
      }
      function Get-FileHash { return [pscustomobject]@{ Hash = ('0' * 64) } }
      function Expand-Archive { throw 'Checksum failure must prevent extraction' }
      function Start-Sleep {
        param([int]$Seconds)
        $global:oracleSleeps++
        if ($Seconds -ne (5 * $global:oracleSleeps)) { throw 'Unexpected retry delay' }
      }
      try {
        & { ${oracle} }
      } catch {
        $global:oracleFailed = $true
        if ($_.Exception.Message -notlike '*Failed to prepare FFmpeg and ffprobe after 3 attempts*') { throw }
      }
      [pscustomobject]@{ attempts = $global:oracleAttempts; sleeps = $global:oracleSleeps; failed = $global:oracleFailed } | ConvertTo-Json -Compress
    `]);
    assert.deepEqual(JSON.parse(stdout), scenario === "installed"
      ? { attempts: 0, sleeps: 0, failed: false }
      : { attempts: 3, sleeps: 2, failed: true }, scenario);
  }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("release workflows use dated, product-specific changelogs", async () => {
  const [kDownloader, trueDown, selectorSource, agents, changelogGuide, gitignore] =
    await Promise.all([
      read(".github/workflows/publish-extension.yml"),
      read(".github/workflows/publish-truedown.yml"),
      read("tools/read-latest-changelog.ps1"),
      read("AGENTS.md"),
      read("changelog/README.md"),
      read(".gitignore"),
    ]);

  for (const [product, directory] of [
    ["kdownloader", "changelog/kdownloader"],
    ["truedown", "changelog/truedown"],
  ]) {
    const datedFiles = (await readdir(path.join(root, directory)))
      .filter((name) => /^\d{4}-\d{2}-\d{2}-\d{3}-.+\.md$/.test(name))
      .sort()
      .reverse();
    assert.ok(datedFiles.length > 0, `${product} requires a dated release note`);
    const latest = await read(`${directory}/${datedFiles[0]}`);
    assert.match(latest, /^# .+/);
    assert.match(latest, /## Verification/);
  }

  assert.match(kDownloader, /-Product KDownloader -OutputFile release-notes\.md/);
  const publisher = await read(".github/workflows/truedown-publish-platform.yml");
  assert.match(publisher, /-Product TrueDown -OutputFile release-notes\.md/);
  assert.match(kDownloader, /body_path:\s*release-notes\.md/);
  const writer = await read("truedown/tools/publish-platform.mjs");
  assert.match(writer, /readFile\("release-notes\.md"/);
  assert.match(writer, /body: notes/);
  assert.match(kDownloader, /generate_release_notes:\s*false/);
  assert.match(writer, /generate_release_notes:\s*false/);
  assert.match(selectorSource, /ValidateSet\("KDownloader", "TrueDown"\)/);
  assert.match(selectorSource, /Sort-Object Name -Descending/);
  assert.match(changelogGuide, /Changes affecting both products require one product-specific note in each directory/);
  assert.doesNotMatch(agents, /^- \d{4}-\d{2}-\d{2}:/m);
  assert.match(gitignore, /!changelog\/\*\.md/);
  assert.match(gitignore, /!changelog\/\*\/\*\.md/);
});

test("KDownloader releases use one product version plus a monotonic build component", async () => {
  const [manifestSource, workflow, buildSource, versionReader, agents] = await Promise.all([
    read("manifest.json"),
    read(".github/workflows/publish-extension.yml"),
    read("tools/build-extension.ps1"),
    read("tools/read-extension-version.ps1"),
    read("AGENTS.md"),
  ]);
  const manifest = JSON.parse(manifestSource);

  assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.notEqual(manifest.version, "1.0.0");
  const { stdout } = await run("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    path.join(root, "tools", "read-extension-version.ps1"),
  ]);
  assert.equal(stdout.trim(), manifest.version);

  assert.match(versionReader, /MAJOR\.MINOR\.PATCH/);
  assert.match(versionReader, /components must not exceed 65535/);
  assert.match(buildSource, /\[Nullable\[int\]\]\$BuildNumber/);
  assert.match(buildSource, /\$stagedManifest\.version = "\$baseVersion\.\$BuildNumber"/);
  assert.match(buildSource, /version_name/);
  assert.match(workflow, /\.\/tools\/read-extension-version\.ps1/);
  assert.match(workflow, /-BuildNumber \$env:BUILD_NUMBER/);
  assert.match(workflow, /KDownloader-v\$version-build-\$env:BUILD_NUMBER\.zip/);
  assert.match(workflow, /kdownloader-v\$version-build-\$env:BUILD_NUMBER/);
  assert.match(agents, /History source identities must never fork beyond exactly two namespaces/);
  assert.match(agents, /manifest\.json` is the single source for KDownloader's three-component/);
});

test("release-note selector cannot cross product boundaries", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-release-notes-");
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));

  const kDownloaderDirectory = path.join(fixtureRoot, "kdownloader");
  const trueDownDirectory = path.join(fixtureRoot, "truedown");
  await Promise.all([mkdir(kDownloaderDirectory), mkdir(trueDownDirectory)]);
  await Promise.all([
    writeFile(path.join(kDownloaderDirectory, "2026-08-25-001-extension.md"), "older extension note\n"),
    writeFile(path.join(kDownloaderDirectory, "2026-08-26-001-extension.md"), "latest extension note\n"),
    writeFile(path.join(trueDownDirectory, "2026-08-27-001-truedown.md"), "newer TrueDown note\n"),
    writeFile(path.join(kDownloaderDirectory, "not-dated.md"), "invalid newest extension note\n"),
  ]);

  const selector = path.join(root, "tools", "read-latest-changelog.ps1");
  const extensionOutput = path.join(fixtureRoot, "extension-release-notes.md");
  const trueDownOutput = path.join(fixtureRoot, "truedown-release-notes.md");
  await run("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", selector,
    "-Product", "KDownloader", "-ChangelogDirectory", fixtureRoot,
    "-OutputFile", extensionOutput,
  ]);
  await run("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", selector,
    "-Product", "TrueDown", "-ChangelogDirectory", fixtureRoot,
    "-OutputFile", trueDownOutput,
  ]);

  assert.equal(await readFile(extensionOutput, "utf8"), "latest extension note\n");
  assert.equal(await readFile(trueDownOutput, "utf8"), "newer TrueDown note\n");

  await Promise.all([
    rm(path.join(kDownloaderDirectory, "2026-08-25-001-extension.md")),
    rm(path.join(kDownloaderDirectory, "2026-08-26-001-extension.md")),
  ]);
  await assert.rejects(
    run("pwsh", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", selector,
      "-Product", "KDownloader", "-ChangelogDirectory", fixtureRoot,
      "-OutputFile", extensionOutput,
    ]),
    /No dated KDownloader changelog file/,
  );
});

test("release-note fixtures support a temporary directory reached through an OS alias", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-temp-alias-");
  const physical = path.join(fixtureRoot, "physical");
  const alias = path.join(fixtureRoot, "alias");
  await mkdir(physical);
  await symlink(physical, alias, "junction");
  t.after(async () => {
    await unlinkIfPresent(alias);
    await rm(fixtureRoot, { recursive: true, force: true });
  });
  const env = { ...process.env, TMPDIR: alias, TMP: alias, TEMP: alias };
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await run(process.execPath, [
    "--test", "--test-reporter=tap", "--test-name-pattern=^release-note selector", import.meta.filename,
  ], {
    env,
    timeout: 30000,
  });
  assert.match(stdout, /# pass 3\b/);
});

test("release-note selector refuses a reparse-point product directory", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-release-link-");
  const outside = await temporaryDirectory("kdownloader-release-outside-");
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "2026-08-30-001-secret.md"), "must not be copied\n");
  await symlink(outside, path.join(fixtureRoot, "kdownloader"), "junction");

  const selector = path.join(root, "tools", "read-latest-changelog.ps1");
  await assert.rejects(
    run("pwsh", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", selector,
      "-Product", "KDownloader", "-ChangelogDirectory", fixtureRoot,
      "-OutputFile", path.join(fixtureRoot, "release-notes.md"),
    ]),
    /symbolic link or junction/i,
  );
});

test("release-note selector refuses a reparse point in an input ancestor", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-release-ancestor-");
  const outside = await temporaryDirectory("kdownloader-release-ancestor-outside-");
  const holder = path.join(fixtureRoot, "holder");
  const link = path.join(holder, "linked-root");
  await mkdir(path.join(outside, "changelog", "kdownloader"), { recursive: true });
  await mkdir(holder);
  await writeFile(
    path.join(outside, "changelog", "kdownloader", "2026-08-30-001-secret.md"),
    "must not cross an ancestor junction\n",
  );
  await symlink(outside, link, "junction");
  t.after(async () => {
    await unlinkIfPresent(link);
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const selector = path.join(root, "tools", "read-latest-changelog.ps1");
  await assert.rejects(
    run("pwsh", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", selector,
      "-Product", "KDownloader",
      "-ChangelogDirectory", path.join(link, "changelog"),
      "-OutputFile", path.join(fixtureRoot, "release-notes.md"),
    ]),
    /symbolic link or junction/i,
  );
});

test("monorepo release workflows are independently path scoped", async () => {
  const [kDownloader, trueDown, trueDownBuild, extensionBuild] = await Promise.all([
    read(".github/workflows/publish-extension.yml"),
    read(".github/workflows/publish-truedown.yml"),
    read("truedown/build.ps1"),
    read("tools/build-extension.ps1"),
  ]);
  const kDownloaderPaths = workflowPaths(kDownloader);
  const trueDownPaths = workflowPaths(trueDown);

  assert.ok(kDownloaderPaths.includes("background/**"));
  assert.ok(kDownloaderPaths.includes("changelog/kdownloader/**"));
  assert.ok(kDownloaderPaths.includes("tools/read-extension-version.ps1"));
  assert.ok(!kDownloaderPaths.includes("changelog/**"));
  assert.ok(!kDownloaderPaths.some((entry) => entry.startsWith("changelog/truedown")));
  assert.ok(!kDownloaderPaths.includes("truedown/**"));
  assert.ok(trueDownPaths.includes("truedown/**"));
  assert.ok(trueDownPaths.includes("changelog/truedown/**"));
  assert.ok(!trueDownPaths.some((entry) => entry.startsWith("changelog/kdownloader")));
  assert.ok(trueDownPaths.includes("tools/read-latest-changelog.ps1"));
  assert.match(trueDown, /working-directory:\s*truedown/);
  assert.match(trueDown, /RELEASE_TAG:\s*truedown-build-/);
  assert.match(trueDown, /UPDATE_MANIFEST:\s*truedown-update-/);
  assert.match(trueDown, /Get-FileHash -Algorithm SHA256/);
  assert.match(trueDownBuild, /OutputDirectory must be inside/);
  assert.match(trueDownBuild, /\.truedown-clean-/);
  assert.match(trueDownBuild, /Directory\]::Move\(\$fullPath, \$quarantine\)/);
  assert.match(trueDownBuild, /Assert-NoReparseTree \$quarantine/);
  assert.match(trueDownBuild, /ARIA2_COPYING/);
  assert.match(extensionBuild, /\.kdownloader-build-/);
  assert.match(extensionBuild, /\.kdownloader-clean-/);
  assert.match(extensionBuild, /Directory\]::Move\(\$stagingPath, \$outputPath\)/);
  assert.match(extensionBuild, /File\]::Copy\(\$file\.FullName, \$destination, \$false\)/);
});

test("release workflows pin actions and bind releases to the tested commit", async () => {
  const [kDownloader, trueDown, dependabot] = await Promise.all([
    read(".github/workflows/publish-extension.yml"),
    read(".github/workflows/publish-truedown.yml"),
    read(".github/dependabot.yml"),
  ]);

  for (const workflow of [kDownloader, trueDown]) {
    const references = actionReferences(workflow);
    assert.ok(references.length > 0, "workflow must use at least one action");
    for (const { reference, version } of references) {
      if (["./.github/workflows/test-native-desktop.yml", "./.github/workflows/truedown-publish-platform.yml"].includes(reference)) {
        const native = await read(reference);
        assert.match(native, /workflow_call:/);
        for (const action of actionReferences(native)) {
          assert.match(action.reference, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/);
        }
        continue;
      }
      assert.match(reference, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/, `${reference} must use an immutable commit`);
      assert.match(version || "", /^v\d+(?:\.\d+){1,2}$/, `${reference} must document its release version`);
    }
    assert.match(workflow, /persist-credentials:\s*false/);
    if (workflow === kDownloader) assert.match(workflow, /target_commitish:\s*\$\{\{ github\.sha \}\}/);
    assert.match(workflow, /timeout-minutes:\s*\d+/);
  }

  assert.match(kDownloader, /run:\s*npm test/);
  assert.match(kDownloader, /python -m unittest tests\/migrate_history_json_test\.py/);
  assert.match(kDownloader, /group:\s*publish-extension-\$\{\{ github\.ref \}\}/);
  assert.match(trueDown, /run:\s*go vet \.\/\.\.\./);
  assert.match(trueDown, /run:\s*node --test tests\/releaseWorkflow\.test\.mjs/);
  assert.match(dependabot, /package-ecosystem:\s*"github-actions"/);
  assert.match(dependabot, /interval:\s*"weekly"/);
});

test("TrueDown Windows distribution includes an installer and keeps updater compatibility", async () => {
  const [workflow, build, configSource, acceptance] = await Promise.all([
    read(".github/workflows/publish-truedown.yml"), read("truedown/build.ps1"),
    read("truedown/desktop/tauri.windows.conf.json"), read("truedown/tools/test-windows-installer.ps1"),
  ]);
  const config = JSON.parse(configSource);
  assert.deepEqual(config.bundle.targets, ["nsis"]);
  assert.equal(config.bundle.windows.nsis.installMode, "currentUser");
  assert.equal(config.bundle.windows.webviewInstallMode.type, "downloadBootstrapper");
  assert.equal(config.bundle.resources["../aria2/aria2c.exe"], "aria2c.exe");
  assert.equal(config.bundle.resources["../windows/README.md"], "README.md");
  assert.match(build, /tauri bundle --bundles nsis --target \$target/);
  assert.match(build, /Remove-TreeSafely -Root \$metadata.target_directory -Path \$installerOutput/);
  assert.match(workflow, /test-windows-installer\.ps1/);
  const updater = workflow.indexOf("Verify release installer through the Windows updater");
  assert.ok(updater > workflow.indexOf("Create update manifest") && updater < workflow.indexOf("Upload build artifact"));
  assert.match(workflow, /TRUEDOWN_TEST_RELEASE_UPDATE: "1"\s+run: go test \.\/internal\/systemupdate -run '\^TestWindowsReleaseInstallerUpdate\$' -count=1/);
  assert.match(workflow, /Copy-Item -LiteralPath "truedown\/dist\/TrueDown-build-\$env:BUILD_NUMBER-windows-amd64-setup\.exe" -Destination \./);
  assert.match(await read("truedown/tools/publish-platform.mjs"), /target_commitish: commit/);
  assert.doesNotMatch(workflow, /installer-bridge\.json|\$bridge\.build/);
  assert.match(workflow, /Every release must bridge those clients/);
  assert.match(acceptance, /RUNNER_ENVIRONMENT -ne "github-hosted"/);
  assert.match(acceptance, /Get-FileHash/);
  assert.match(acceptance, /package-smoke\.mjs/);
  assert.match(acceptance, /uninstall\.exe/);
});

test("TrueDown publishes independently after the matching build and native checks", async () => {
  const workflow = await read(".github/workflows/publish-truedown.yml");
  const windows = workflow.split("  build-windows:")[1].split("  build-linux-amd64:")[0];
  const unix = workflow.split("  build-linux-amd64:")[1].split("  native-windows:")[0];
  const publish = await read(".github/workflows/truedown-publish-platform.yml");
  assert.match(windows, /runs-on: windows-latest/);
  assert.match(workflow, /ARTIFACT_NAME: TrueDown-build-\$\{\{ needs\.release-number\.outputs\.build_number \}\}\.zip/);
  assert.doesNotMatch(workflow, /github\.run_number/);
  assert.match(workflow, /group: publish-truedown/);
  assert.match(workflow, /git merge-base --is-ancestor "\$SOURCE_COMMIT" "\$GITHUB_SHA"/);
  assert.match(workflow, /REQUESTED_BUILD: \$\{\{ inputs\.build \}\}/);
  assert.match(workflow, /REQUESTED_PLATFORM: \$\{\{ inputs\.platform \}\}/);
  assert.match(workflow, /run: node truedown\/tools\/release-number\.mjs resolve/);
  assert.match(windows, /needs: \[release-number\]/);
  assert.match(unix, /needs: \[release-number\]/);
  assert.match(windows, /name = \$archive\.Name/);
  assert.match(windows, /size = \$archive\.Length/);
  assert.match(windows, /Get-FileHash -Algorithm SHA256 -LiteralPath \$archive\.FullName/);
  assert.match(windows, /python -m unittest discover -s truedown\/tools -p test_validate_release\.py/);
  assert.doesNotMatch(windows + unix, /action-gh-release|contents: write/);
  for (const [os, arch, runner] of [
    ["linux", "amd64", "ubuntu-24.04"],
    ["linux", "arm64", "ubuntu-24.04-arm"],
    ["darwin", "arm64", "macos-15"],
  ]) {
    assert.ok(unix.includes(`os: ${os}, arch: ${arch}, runner: ${runner},`));
  }
  assert.match(unix, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(unix, /TRUEDOWN_VERSION: truedown-build-\$\{\{ needs\.release-number\.outputs\.build_number \}\}/);
  assert.match(unix, /TRUEDOWN_BUILD_NUMBER: \$\{\{ needs\.release-number\.outputs\.build_number \}\}/);
  assert.match(unix, /TRUEDOWN_COMMIT: \$\{\{ needs\.release-number\.outputs\.commit \}\}/);
  assert.match(unix, /TRUEDOWN_INTEGRATION: "1"/);
  assert.match(unix, /bash truedown\/build-unix\.sh/);
  assert.match(unix, /bash truedown\/tools\/smoke-linux\.sh/);
  assert.match(unix, /tar -czf/);
  assert.match(unix, /zip -r/);
  assert.match(unix, /if-no-files-found: error/);
  assert.match(windows, /schemaVersion = 3/);
  assert.match(windows, /\$manifest.schemaVersion = 2/);
  assert.match(windows, /protocolVersion = 1/);
  assert.match(windows, /NATIVE_LICENSES\.txt/);
  assert.match(windows, /package-smoke\.mjs/);
  assert.match(unix, /package-smoke\.mjs/);
  assert.match(unix, /codesign --verify --deep --strict/);
  for (const platform of ["windows-amd64", "linux-amd64", "linux-arm64", "macos-arm64"]) {
    const os = platform.split("-")[0];
    const job = workflow.split("  publish-" + platform + ":")[1].split(/\r?\n  [a-z-]+[0-9]*:/)[0];
    const build = os === "windows" ? "windows" : platform;
    assert.ok(job.includes("needs: [release-number, build-" + build + ", native-" + os + "]"));
    assert.ok(job.includes("platform: " + platform));
    assert.ok(job.includes("uses: ./.github/workflows/truedown-publish-platform.yml"));
    assert.match(job, /commit: \$\{\{ needs\.release-number\.outputs\.commit \}\}/);
    assert.match(job, /release_id: \$\{\{ needs\.release-number\.outputs\.release_id \}\}/);
    assert.ok(workflow.includes("contains(fromJSON(needs.release-number.outputs.platforms), '" + platform + "')"));
  }
  for (const build of [windows,unix]) assert.match(build, /ref: \$\{\{ needs\.release-number\.outputs\.commit \}\}/);
  const native = await read(".github/workflows/test-native-desktop.yml");
  assert.match(native, /ref: \$\{\{ inputs\.commit \|\| github\.sha \}\}/);
  assert.match(native, /fromJSON\(inputs\.runner/);
  assert.match(publish, /group: truedown-release-assets-\$\{\{ inputs\.build \}\}\s+queue: max/);
  assert.doesNotMatch(publish, /always\(\)|continue-on-error|merge-multiple|--clobber/);
  assert.match(publish, /name: TrueDown-truedown-build-\$\{\{ inputs.build \}\}-\$\{\{ inputs.platform \}\}/);
  assert.match(publish, /validate_release\.py release-assets --build "\$BUILD_NUMBER" --platform "\$PLATFORM"/);
  assert.ok(publish.indexOf("validate_release.py") < publish.indexOf("node truedown/tools/publish-platform.mjs"));
  assert.match(publish, /verify:\s+needs: attach/);
  assert.match(publish, /releases\?per_page=50/);
  const publicCheck = publish.split('name: Verify updater-visible release metadata')[1];
  assert.doesNotMatch(publicCheck, /GH_TOKEN|Authorization|gh api/);
  assert.match(publicCheck, /curl --fail --silent --show-error --max-time 30/);
  assert.equal(publicCheck.match(/--dump-header public-headers\.txt/g)?.length, 2);
  assert.match(publicCheck, /header retry-after/);
  assert.match(publicCheck, /header x-ratelimit-reset/);
  assert.match(publicCheck, /--release-tag "\$RELEASE_TAG"/);
  assert.match(publicCheck, /--release-id "\$RELEASE_ID"/);
  assert.match(publicCheck, /--asset-metadata public-assets.json/);
  assert.match(publicCheck, /releases\/\$RELEASE_ID\/assets\?per_page=100/);
  assert.doesNotMatch(workflow, /macos-15-intel|macos-amd64|os: darwin, arch: amd64/);
  assert.match(publicCheck, /--receipt "\$RECEIPT"/);
});

test("cross-platform validation builds and starts all packages on matching native runners", async () => {
  const workflow = await read(".github/workflows/test-cross-platform.yml");
  const [repository, native] = workflow.split("  repository-tests:")[1].split("  package-matrix:");
  assert.match(repository, /actions\/setup-node@[a-f0-9]{40}/);
  assert.match(repository, /node-version: 22/);
  assert.match(repository, /run: npm test/);
  assert.match(repository, /TRUEDOWN_INTEGRATION: "1"/);
  assert.match(repository, /go test \.\/\.\.\./);
  assert.match(repository, /go vet \.\/\.\.\./);
  assert.match(repository, /test-unix-build-safety\.sh/);
  assert.doesNotMatch(repository, /build-unix\.sh/);

  const targets = [...native.matchAll(/- \{ os: (\w+), arch: (\w+), runner: ([\w.-]+) \}/g)]
    .map(([, os, arch, runner]) => [os, arch, runner]);
  assert.deepEqual(targets, [
    ["linux", "amd64", "ubuntu-24.04"],
    ["linux", "arm64", "ubuntu-24.04-arm"],
    ["darwin", "arm64", "macos-15"],
  ]);
  assert.match(native, /runs-on: \$\{\{ matrix\.target\.runner \}\}/);
  assert.match(native, /RUSTUP_TOOLCHAIN: 1\.98\.1/);
  const build = native.indexOf("- name: Build package");
  assert.ok(build > 0);
  const preparation = native.slice(0, build);
  for (const required of ["actions/setup-go@", "actions/setup-node@", "node-version: 22",
    "rustup toolchain install 1.98.1", "npm ci --prefix truedown/desktop",
    "libwebkit2gtk-4.1-dev", "libayatana-appindicator3-dev", "libxdo-dev", "libssl-dev",
    "pkg-config", "xvfb", "xauth", "dbus-x11", "brew install aria2"]) {
    assert.ok(preparation.includes(required), `${required} must be prepared before native compilation`);
  }
  const acceptance = native.slice(build);
  assert.match(acceptance, /build-unix\.sh "\$\{\{ matrix\.target\.os \}\}" "\$\{\{ matrix\.target\.arch \}\}"/);
  assert.match(acceptance, /smoke-linux\.sh "\$PACKAGE_DIRECTORY\/truedown-core"/);
  assert.match(acceptance, /xvfb-run -a dbus-run-session -- node .*package-smoke\.mjs "\$PACKAGE_DIRECTORY\/TrueDown" --virtual-display/);
  assert.match(acceptance, /package-smoke\.mjs "\$PACKAGE_DIRECTORY\/TrueDown\.app\/Contents\/MacOS\/TrueDown"/);
  assert.match(acceptance, /codesign --verify --deep --strict/);
  assert.doesNotMatch(native, /continue-on-error|contents: write/);
  for (const { reference } of actionReferences(workflow)) {
    assert.match(reference, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/);
  }
});

test("extension build refuses to clean through a directory junction", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-build-boundary-");
  const target = path.join(fixtureRoot, "outside-target");
  const marker = path.join(target, "must-survive.txt");
  const junction = path.join(root, "dist", `unsafe-build-${process.pid}-${Date.now()}`);
  await mkdir(target, { recursive: true });
  await writeFile(marker, "preserve\n");
  await mkdir(path.dirname(junction), { recursive: true });
  await symlink(target, junction, "junction");
  t.after(async () => {
    await unlinkIfPresent(junction);
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  const build = path.join(root, "tools", "build-extension.ps1");
  await assert.rejects(
    run("pwsh", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", build,
      "-OutputDirectory", path.relative(root, junction),
    ]),
    /symbolic link or junction/,
  );
  await access(marker);
});

test("extension build refuses to clean a tree containing a directory junction", async (t) => {
  const fixtureRoot = await temporaryDirectory("kdownloader-build-tree-boundary-");
  const target = path.join(fixtureRoot, "outside-target");
  const marker = path.join(target, "must-survive.txt");
  const output = path.join(root, "dist", `unsafe-tree-${process.pid}-${Date.now()}`);
  const junction = path.join(output, "nested-junction");
  await mkdir(target, { recursive: true });
  await writeFile(marker, "preserve\n");
  await mkdir(output, { recursive: true });
  await symlink(target, junction, "junction");
  t.after(async () => {
    await unlinkIfPresent(junction);
    await rm(output, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  const build = path.join(root, "tools", "build-extension.ps1");
  await assert.rejects(
    run("pwsh", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", build,
      "-OutputDirectory", path.relative(root, output),
    ]),
    /symbolic link or junction/,
  );
  await access(marker);
});

test("TrueDown build refuses an output directory junction before compilation", async (t) => {
  const fixtureRoot = await temporaryDirectory("truedown-build-boundary-");
  const target = path.join(fixtureRoot, "outside-target");
  const marker = path.join(target, "must-survive.txt");
  const trueDownRoot = path.join(root, "truedown");
  const junction = path.join(trueDownRoot, "dist", `unsafe-build-${process.pid}-${Date.now()}`);
  await mkdir(target, { recursive: true });
  await writeFile(marker, "preserve\n");
  await mkdir(path.dirname(junction), { recursive: true });
  await symlink(target, junction, "junction");
  t.after(async () => {
    await unlinkIfPresent(junction);
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  await assertBuildRejectsBeforeCompilation("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(trueDownRoot, "build.ps1"),
    "-OutputDirectory", path.relative(trueDownRoot, junction),
  ]);
  await access(marker);
});

test("TrueDown build refuses an internal directory junction before compilation", async (t) => {
  const fixtureRoot = await temporaryDirectory("truedown-build-tree-boundary-");
  const target = path.join(fixtureRoot, "outside-target");
  const marker = path.join(target, "must-survive.txt");
  const trueDownRoot = path.join(root, "truedown");
  const output = path.join(trueDownRoot, "dist", `unsafe-tree-${process.pid}-${Date.now()}`);
  const junction = path.join(output, "nested-junction");
  await mkdir(target, { recursive: true });
  await writeFile(marker, "preserve\n");
  await mkdir(output, { recursive: true });
  await symlink(target, junction, "junction");
  t.after(async () => {
    await unlinkIfPresent(junction);
    await rm(output, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  await assertBuildRejectsBeforeCompilation("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(trueDownRoot, "build.ps1"),
    "-OutputDirectory", path.relative(trueDownRoot, output),
  ]);
  await access(marker);
});

test("TrueDown build refuses a junction in embedded source inputs before compilation", async (t) => {
  const fixtureRoot = await temporaryDirectory("truedown-build-source-boundary-");
  const target = path.join(fixtureRoot, "outside-web");
  const trueDownRoot = path.join(root, "truedown");
  const junction = path.join(trueDownRoot, "web", `unsafe-source-${process.pid}-${Date.now()}`);
  await mkdir(target, { recursive: true });
  await symlink(target, junction, "junction");
  t.after(async () => {
    await unlinkIfPresent(junction);
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  await assertBuildRejectsBeforeCompilation("pwsh", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(trueDownRoot, "build.ps1"),
    "-OutputDirectory", `dist/source-boundary-${process.pid}-${Date.now()}`,
  ]);
});
