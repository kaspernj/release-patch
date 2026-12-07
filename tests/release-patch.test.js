import assert from "node:assert/strict"
import {execFileSync, spawn} from "node:child_process"
import {createServer} from "node:http"
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {dirname, join, resolve} from "node:path"
import test from "node:test"
import {fileURLToPath, pathToFileURL} from "node:url"
import {createProviderClient, evaluateRequiredChecks, parseGateConfig} from "../bin/ci-gate.js"

const testDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(testDirectory, "..")
const releasePatchBin = join(projectRoot, "bin/release-patch.js")
const projectPackageJson = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"))

// The version manifests npm's bump touches and that the release commit is expected to carry.
const versionManifestFiles = ["package.json", "package-lock.json", "npm-shrinkwrap.json"]

/** @typedef {"SIGINT" | "SIGTERM"} TestTerminationSignal */

/**
 * @typedef {object} ScenarioOptions
 * @property {string | null} [name] The package name (null omits it; defaults to "fixture-package").
 * @property {string} [version] The package.json version field (defaults to "0.0.0").
 * @property {boolean} [private] Whether the manifest is marked private.
 * @property {Record<string, string>} [scripts] The package scripts (defaults to none).
 * @property {boolean} [packageLock] Whether to create a package-lock.json fixture.
 * @property {boolean} [shrinkwrap] Whether to create an npm-shrinkwrap.json fixture.
 * @property {string[]} [annotatedTags] Annotated tags to create (and normally push) at HEAD.
 * @property {string[]} [lightweightTags] Lightweight tags to create (and normally push) at HEAD.
 * @property {string[]} [published] Registry seed as `name@version` specs (defaults to the latest annotated tag).
 * @property {boolean} [pushTags] Whether to push the created tags to origin (defaults to true).
 * @property {boolean} [extraCommit] Whether to add and push a commit after tagging so the latest tag is not at HEAD.
 * @property {string} [gitignore] The .gitignore contents (defaults to ignoring node_modules).
 */

/**
 * @typedef {object} ScenarioContext
 * @property {string} workspace The temporary workspace root.
 * @property {string} work The real Git work repository the CLI runs in.
 * @property {string} origin The bare Git origin the work repo pushes to.
 * @property {string} fakeBin The directory holding the fake npm and logging git shim.
 * @property {string} commandLog The path the fake commands append their invocations to.
 * @property {string} registryFile The JSON file backing the fake npm registry.
 * @property {string} githubReleasesFile The JSON file backing the fake GitHub releases.
 * @property {string} visibilityStateFile State used to simulate delayed registry propagation.
 * @property {string} realGit The absolute path to the real git binary.
 */

/**
 * Resolves the real git binary from PATH before any fake bin shadows it.
 * @returns {string} The absolute path to the real git executable.
 */
function realGitPath() {
  const directories = (process.env.PATH ?? "").split(":")
  const gitPath = directories.map((directory) => join(directory, "git")).find((candidate) => existsSync(candidate))

  if (gitPath === undefined) throw new Error("could not locate the real git binary on PATH")

  return gitPath
}

const realGit = realGitPath()

/**
 * Runs the real git binary and returns its stdout.
 * @param {string} cwd The working directory to run git in.
 * @param {string[]} args The git arguments.
 * @returns {string} The command stdout.
 */
function git(cwd, args) {
  return execFileSync(realGit, args, {cwd, encoding: "utf8"})
}

/**
 * Writes an executable test command.
 * @param {string} path The executable path.
 * @param {string} contents The executable contents.
 */
function writeExecutable(path, contents) {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

/**
 * Builds a fake npm that records every invocation, updates the version manifests on `npm version`,
 * drives a file-backed fake registry for `view`/`publish`, and can be steered to fail its dry-run,
 * publish, or a specific version lookup — so a release runs end to end without a real registry.
 * @returns {string} The executable script contents.
 */
function fakeNpmScript() {
  return `#!/usr/bin/env node
import {execFileSync} from "node:child_process"
import {appendFileSync, existsSync, readFileSync, writeFileSync} from "node:fs"
import {join} from "node:path"

const args = process.argv.slice(2)
appendFileSync(process.env.COMMAND_LOG, "npm " + args.join(" ") + "\\n")

// Records only the *key* npm was handed a scoped credential under, never its value.
if (process.env.REGISTRY_AUTH_MARKER) {
  const authKey = Object.keys(process.env).find((key) => /^npm_config_[^\\s]*\\/:_authToken$/u.test(key))
  if (authKey !== undefined) writeFileSync(process.env.REGISTRY_AUTH_MARKER, authKey.slice("npm_config_".length) + "\\n")
}

function readRegistry() {
  if (!existsSync(process.env.REGISTRY_FILE)) return []
  return JSON.parse(readFileSync(process.env.REGISTRY_FILE, "utf8"))
}

function writeRegistry(list) {
  writeFileSync(process.env.REGISTRY_FILE, JSON.stringify(list))
}

function specVersion(spec) {
  return spec.slice(spec.lastIndexOf("@") + 1)
}

function pauseAt(stage) {
  if (process.env.NPM_PAUSE_AT !== stage) return
  writeFileSync(process.env.NPM_PAUSE_MARKER, stage)
  const wait = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(process.env.NPM_PAUSE_RELEASE)) Atomics.wait(wait, 0, 0, 10)
}

const command = args[0]

if (command === "whoami") {
  process.exit(process.env.NPM_WHOAMI_FAIL === "1" ? 1 : 0)
}

if (command === "login") {
  process.exit(0)
}

if (command === "config" && args[1] === "get") {
  const fixtureKey = args[2] === "userconfig" ? "FAKE_USERCONFIG_PATH"
    : args[2] === "globalconfig" ? "FAKE_GLOBALCONFIG_PATH"
      : \`FAKE_NPM_CONFIG_\${args[2]}\`
  const value = process.env[fixtureKey] ?? (args[2] === "registry" ? "https://registry.npmjs.org/" : "")
  if (value !== "") process.stdout.write(value + "\\n")
  process.exit(0)
}

if (command === "install") {
  pauseAt("install")
  if (process.env.INSTALL_STRAY_FILE) writeFileSync(join(process.cwd(), process.env.INSTALL_STRAY_FILE), "stray\\n")
  if (process.env.INSTALL_TRACKED_FILE) writeFileSync(join(process.cwd(), process.env.INSTALL_TRACKED_FILE), "mutated by install\\n")
  if (process.env.INSTALL_LOCKFILE) writeFileSync(join(process.cwd(), "package-lock.json"), JSON.stringify({name: "generated", version: "0.0.0"}) + "\\n")
  process.exit(0)
}

if (command === "run" && args[1] === "build") {
  pauseAt("build")
  if (process.env.BUILD_FAIL === "1") process.exit(1)
  if (process.env.BUILD_STRAY_FILE) writeFileSync(join(process.cwd(), process.env.BUILD_STRAY_FILE), "stray\\n")
  if (process.env.BUILD_IGNORED_FILE) writeFileSync(join(process.cwd(), process.env.BUILD_IGNORED_FILE), "ignored\\n")
  if (process.env.BUILD_TRACKED_FILE) writeFileSync(join(process.cwd(), process.env.BUILD_TRACKED_FILE), "mutated by build\\n")
  process.exit(0)
}

if (command === "version") {
  if (process.env.NPM_VERSION_FAIL === "1") process.exit(1)
  const nextVersion = args[1]
  for (const file of ["package.json", "package-lock.json", "npm-shrinkwrap.json"]) {
    const path = join(process.cwd(), file)
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.version = nextVersion
    if (manifest.packages && manifest.packages[""]) manifest.packages[""].version = nextVersion
    writeFileSync(path, JSON.stringify(manifest, null, 2) + "\\n")
  }
  process.exit(0)
}

if (command === "publish") {
  if (args.includes("--dry-run")) {
    pauseAt("dry-run")
    if (process.env.NPM_DRYRUN_FAIL === "1") {
      process.stderr.write("npm error the publish dry-run failed\\n")
      process.exit(1)
    }
    if (process.env.DRYRUN_STRAY_FILE) writeFileSync(join(process.cwd(), process.env.DRYRUN_STRAY_FILE), "stray\\n")
    if (process.env.DRYRUN_TRACKED_FILE) writeFileSync(join(process.cwd(), process.env.DRYRUN_TRACKED_FILE), "mutated by dry-run\\n")
    if (process.env.DRYRUN_MOVE_HEAD) execFileSync(process.env.REAL_GIT, ["checkout", "--detach", process.env.DRYRUN_MOVE_HEAD], {stdio: "inherit"})
    if (process.env.DRYRUN_MOVE_MASTER) execFileSync(process.env.REAL_GIT, ["update-ref", "refs/heads/master", process.env.DRYRUN_MOVE_MASTER], {stdio: "inherit"})
    if (process.env.DRYRUN_MOVE_RELEASE_TAG) execFileSync(process.env.REAL_GIT, ["update-ref", "refs/tags/v1.0.0", process.env.DRYRUN_MOVE_RELEASE_TAG], {stdio: "inherit"})
    if (process.env.DRYRUN_SUPERSEDE_TAG) execFileSync(process.env.REAL_GIT, ["tag", "-a", process.env.DRYRUN_SUPERSEDE_TAG, process.env.DRYRUN_SUPERSEDE_TO, "-m", process.env.DRYRUN_SUPERSEDE_TAG], {stdio: "inherit"})
    process.exit(0)
  }
  pauseAt("publish")
  if (process.env.NPM_PUBLISH_REFUSAL) {
    process.stderr.write(process.env.NPM_PUBLISH_REFUSAL + "\\n")
    process.exit(1)
  }
  if (process.env.NPM_PUBLISH_FAIL === "1") {
    process.stderr.write("npm error code E500\\nnpm error the publish failed\\n")
    process.exit(1)
  }
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"))
  const spec = manifest.name + "@" + manifest.version
  const registry = readRegistry()
  if (!registry.includes(spec)) registry.push(spec)
  writeRegistry(registry)
  if (process.env.NPM_VISIBILITY_MISSES) {
    writeFileSync(process.env.NPM_VISIBILITY_STATE_FILE, JSON.stringify({spec, misses: 0}))
  }
  process.exit(0)
}

if (command === "view") {
  const spec = args[1]
  if (args.slice(2).join(" ") === "version gitHead --json" && process.env.NPM_METADATA_VERSION) {
    process.stdout.write(JSON.stringify({version: process.env.NPM_METADATA_VERSION, gitHead: process.env.NPM_METADATA_GIT_HEAD}) + "\\n")
    process.exit(0)
  }
  const errorVersion = process.env.NPM_VIEW_ERROR_VERSION
  if (errorVersion && spec.endsWith("@" + errorVersion)) {
    process.stderr.write((process.env.NPM_VIEW_ERROR_STDERR || "") + "\\n")
    process.exit(Number(process.env.NPM_VIEW_ERROR_EXIT || "1"))
  }
  if (process.env.NPM_VISIBILITY_MISSES && existsSync(process.env.NPM_VISIBILITY_STATE_FILE)) {
    const visibility = JSON.parse(readFileSync(process.env.NPM_VISIBILITY_STATE_FILE, "utf8"))
    if (visibility.spec === spec && visibility.misses < Number(process.env.NPM_VISIBILITY_MISSES)) {
      visibility.misses += 1
      writeFileSync(process.env.NPM_VISIBILITY_STATE_FILE, JSON.stringify(visibility))
      process.stderr.write("npm error code E404\\nnpm error 404 registry propagation pending\\n")
      process.exit(1)
    }
    if (process.env.NPM_VISIBILITY_ERROR_AFTER_MISSES) {
      process.stderr.write("npm error code EAI_AGAIN\\nnpm error network registry lookup failed\\n")
      process.exit(1)
    }
  }
  const registry = readRegistry()
  if (registry.includes(spec)) {
    pauseAt("verification")
    process.stdout.write(specVersion(spec) + "\\n")
    process.exit(0)
  }
  process.stderr.write("npm error code E404\\nnpm error 404 Not Found - GET registry - " + spec + " is not in the registry.\\n")
  process.exit(1)
}

process.exit(0)
`
}

/**
 * Builds a git shim that records every invocation and then delegates to the real git binary, so the
 * suite gets a full command log while every branch, tag, commit and push is genuine.
 * @returns {string} The executable script contents.
 */
function fakeGitScript() {
  return `#!/usr/bin/env node
import {execFileSync} from "node:child_process"
import {appendFileSync} from "node:fs"

const args = process.argv.slice(2)
appendFileSync(process.env.COMMAND_LOG, "git " + args.join(" ") + "\\n")

function resolveSha(source) {
  if (/^[0-9a-f]{40}$/u.test(source)) return source
  return execFileSync(process.env.REAL_GIT, ["rev-parse", "--verify", source], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim()
}

function originMasterSha() {
  return execFileSync(process.env.REAL_GIT, [
    "--git-dir",
    process.env.GIT_ORIGIN_PATH,
    "rev-parse",
    "--verify",
    "refs/heads/master"
  ], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim()
}

// A protected default branch refuses a push that would move it. A ref that already carries the pushed
// object is reported up to date and never reaches the instance hook, so an idempotent push stays allowed.
function wouldMoveProtectedMaster(pushArgs) {
  return pushArgs.slice(3).some((refspec) => {
    const separator = refspec.indexOf(":")
    const source = separator >= 0 ? refspec.slice(0, separator) : refspec
    const target = separator >= 0 ? refspec.slice(separator + 1) : "refs/heads/" + refspec

    return target === "refs/heads/master" && resolveSha(source) !== originMasterSha()
  })
}

try {
  if (args[0] === "remote" && args[1] === "get-url" && args.includes("--push") && process.env.GIT_ORIGIN_URL) {
    const configuredUrls = (process.env.GIT_ORIGIN_URLS ?? process.env.GIT_ORIGIN_URL).split("\\n")
    const returnedUrls = args.includes("--all") ? configuredUrls : configuredUrls.slice(0, 1)
    process.stdout.write(returnedUrls.join("\\n") + "\\n")
    process.exit(0)
  }
  if (args.join(" ") === "fetch origin --tags" && process.env.GIT_ADVANCE_ORIGIN_MASTER_ON_TAG_FETCH) {
    execFileSync(process.env.REAL_GIT, [
      "--git-dir",
      process.env.GIT_ORIGIN_PATH,
      "update-ref",
      "refs/heads/master",
      process.env.GIT_ADVANCE_ORIGIN_MASTER_ON_TAG_FETCH
    ], {stdio: "inherit"})
  }
  if (process.env.GIT_PROTECTED_MASTER === "1" && args[0] === "push" && wouldMoveProtectedMaster(args)) {
    process.stderr.write("remote: error: remote hook function rejected\\nremote: Not allowed to push to protected branch master\\nerror: failed to push some refs to 'origin'\\n")
    process.exit(1)
  }
  if (process.env.GIT_ATOMIC_PUSH_FAIL === "1" && args[0] === "push" && args.includes("--atomic")) process.exit(1)
  if (process.env.GIT_TAG_PUSH_FAIL === "1" && args[0] === "push" && args.some((arg) => arg.includes(":refs/tags/"))) process.exit(1)
  const delegatedArgs = args[0] === "ls-remote" && args[2] === process.env.GIT_ORIGIN_URL
    ? [...args.slice(0, 2), process.env.GIT_ORIGIN_PATH, ...args.slice(3)]
    : args
  execFileSync(process.env.REAL_GIT, delegatedArgs, {stdio: "inherit"})
  if (process.env.GIT_TAG_PUSH_FAIL_AFTER_PUSH === "1" && args[0] === "push" && args.some((arg) => arg.includes(":refs/tags/"))) process.exit(1)
} catch (error) {
  process.exit(typeof error.status === "number" ? error.status : 1)
}
`
}

/**
 * Builds a fake GitHub CLI that records exact argv, models immutable release creation, and can
 * simulate failures before or after the remote release mutation.
 * @returns {string} The executable script contents.
 */
function fakeGhScript() {
  return `#!/usr/bin/env node
import {appendFileSync, existsSync, readFileSync, writeFileSync} from "node:fs"

const args = process.argv.slice(2)
appendFileSync(process.env.COMMAND_LOG, "gh " + args.join(" ") + "\\n")

function readReleases() {
  if (!existsSync(process.env.GITHUB_RELEASES_FILE)) return []
  return JSON.parse(readFileSync(process.env.GITHUB_RELEASES_FILE, "utf8"))
}

function writeReleases(releases) {
  writeFileSync(process.env.GITHUB_RELEASES_FILE, JSON.stringify(releases))
}

if (args[0] === "api") {
  if (process.env.GH_API_FAIL === "1") {
    process.stderr.write("gh: service unavailable (HTTP 503)\\n")
    process.exit(1)
  }

  const tag = args.at(-1).split("/").at(-1)
  const release = readReleases().find((candidate) => candidate.tag_name === tag)
  if (!release) {
    process.stderr.write("gh: Not Found (HTTP 404)\\n")
    process.exit(1)
  }

  process.stdout.write(JSON.stringify(release) + "\\n")
  process.exit(0)
}

if (args[0] === "release" && args[1] === "create") {
  const tag = args[2]
  const releases = readReleases()
  if (releases.some((candidate) => candidate.tag_name === tag)) {
    process.stderr.write("a release for this tag already exists\\n")
    process.exit(1)
  }
  if (process.env.GH_CREATE_FAIL === "1") process.exit(1)

  const titleIndex = args.indexOf("--title")
  releases.push({tag_name: tag, name: args[titleIndex + 1], draft: false, prerelease: false})
  writeReleases(releases)
  if (process.env.GH_CREATE_FAIL_AFTER_WRITE === "1") process.exit(1)
  process.exit(0)
}

process.exit(1)
`
}

/**
 * Builds a fake sleep command so visibility retry tests complete without wall-clock delays.
 * @returns {string} The executable script contents.
 */
function fakeSleepScript() {
  return `#!/usr/bin/env node
import {appendFileSync} from "node:fs"

appendFileSync(process.env.COMMAND_LOG, "sleep " + process.argv.slice(2).join(" ") + "\\n")
`
}

/**
 * Applies the fixture package name to a manifest (omitting it entirely for the missing-name case).
 * @param {Record<string, unknown>} manifest The manifest under construction.
 * @param {ScenarioOptions} options The scenario options.
 */
function applyManifestName(manifest, options) {
  if (!("name" in options)) {
    manifest.name = "fixture-package"

    return
  }

  if (options.name !== null && options.name !== undefined) manifest.name = options.name
}

/**
 * Builds the fixture manifest.
 * @param {ScenarioOptions} options The scenario options.
 * @returns {Record<string, unknown>} The manifest to write.
 */
function buildManifest(options) {
  /** @type {Record<string, unknown>} */
  const manifest = {version: options.version ?? "0.0.0", scripts: options.scripts ?? {}}

  applyManifestName(manifest, options)
  if (options.private !== undefined) manifest.private = options.private

  return manifest
}

/**
 * Writes the fixture manifest.
 * @param {string} work The work repository path.
 * @param {ScenarioOptions} options The scenario options.
 */
function writeManifest(work, options) {
  writeFileSync(join(work, "package.json"), JSON.stringify(buildManifest(options), null, 2) + "\n")
}

/**
 * Writes the optional lockfiles that steer the install path and the release commit contents.
 * @param {string} work The work repository path.
 * @param {ScenarioOptions} options The scenario options.
 */
function writeLockfiles(work, options) {
  if (options.packageLock) writeFileSync(join(work, "package-lock.json"), "{}\n")
  if (options.shrinkwrap) writeFileSync(join(work, "npm-shrinkwrap.json"), "{}\n")
}

/**
 * Extracts the `X.Y.Z` version from an exact stable release tag, or null for anything else.
 * @param {string} tag The tag name.
 * @returns {string | null} The version string, or null when the tag is not an exact release tag.
 */
function seedVersion(tag) {
  return /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(tag) ? tag.slice(1) : null
}

/**
 * Derives the default registry seed: every valid annotated tag is treated as already published, so a
 * normal release finds its baseline published and the derived next patch absent.
 * @param {string | null | undefined} name The package name.
 * @param {string[]} annotatedTags The annotated tags.
 * @returns {string[]} The `name@version` specs to seed.
 */
function autoSeedPublished(name, annotatedTags) {
  const packageName = name ?? "fixture-package"
  const specs = []

  for (const tag of annotatedTags) {
    const version = seedVersion(tag)

    if (version !== null) specs.push(`${packageName}@${version}`)
  }

  return specs
}

/**
 * Creates the temporary workspace and returns its paths.
 * @returns {Omit<ScenarioContext, "realGit">} The workspace paths.
 */
function createWorkspace() {
  const workspace = mkdtempSync(join(tmpdir(), "release-patch-int-"))
  const paths = {
    workspace,
    work: join(workspace, "work"),
    origin: join(workspace, "origin.git"),
    fakeBin: join(workspace, "bin"),
    commandLog: join(workspace, "commands.log"),
    registryFile: join(workspace, "registry.json"),
    githubReleasesFile: join(workspace, "github-releases.json"),
    visibilityStateFile: join(workspace, "visibility.json")
  }

  mkdirSync(paths.work)
  mkdirSync(paths.fakeBin)

  return paths
}

/**
 * Writes the fake npm and logging git shim into the workspace bin directory.
 * @param {string} fakeBin The fake bin directory.
 */
function writeFakeBins(fakeBin) {
  writeExecutable(join(fakeBin, "npm"), fakeNpmScript())
  writeExecutable(join(fakeBin, "git"), fakeGitScript())
  writeExecutable(join(fakeBin, "gh"), fakeGhScript())
  writeExecutable(join(fakeBin, "sleep"), fakeSleepScript())
}

/**
 * Initializes the bare origin and the work repo, configuring a deterministic committer identity.
 * @param {Omit<ScenarioContext, "realGit">} paths The workspace paths.
 */
function initRepositories(paths) {
  git(paths.workspace, ["init", "--bare", "--initial-branch=master", paths.origin])
  git(paths.workspace, ["init", "--initial-branch=master", paths.work])
  git(paths.work, ["config", "user.email", "release-patch-test@example.com"])
  git(paths.work, ["config", "user.name", "release-patch-test"])
  git(paths.work, ["config", "commit.gpgsign", "false"])
  git(paths.work, ["config", "tag.gpgsign", "false"])
}

/**
 * Writes the fixture files, records the initial commit and pushes master to origin.
 * @param {string} work The work repository path.
 * @param {string} origin The bare origin path.
 * @param {ScenarioOptions} options The scenario options.
 */
function commitFixture(work, origin, options) {
  writeManifest(work, options)
  writeFileSync(join(work, ".gitignore"), options.gitignore ?? "node_modules\n")
  writeLockfiles(work, options)
  git(work, ["add", "-A"])
  git(work, ["commit", "-m", "init"])
  git(work, ["remote", "add", "origin", origin])
  git(work, ["push", "-u", "origin", "master"])
}

/**
 * Creates the annotated and lightweight tags at the current HEAD.
 * @param {string} work The work repository path.
 * @param {string[]} annotatedTags The annotated tags to create.
 * @param {string[]} lightweightTags The lightweight tags to create.
 */
function tagCommits(work, annotatedTags, lightweightTags) {
  for (const tag of annotatedTags) git(work, ["tag", "-a", tag, "-m", tag])
  for (const tag of lightweightTags) git(work, ["tag", tag])
}

/**
 * Adds and pushes a commit after tagging so the latest tag is no longer at HEAD.
 * @param {string} work The work repository path.
 * @param {ScenarioOptions} options The scenario options.
 */
function addLaterCommitIfRequested(work, options) {
  if (!options.extraCommit) return

  git(work, ["commit", "--allow-empty", "-m", "later work"])
  git(work, ["push", "origin", "master"])
}

/**
 * Pushes the created tags to origin unless the scenario opts out.
 * @param {string} work The work repository path.
 * @param {ScenarioOptions} options The scenario options.
 * @param {string[]} annotatedTags The annotated tags.
 * @param {string[]} lightweightTags The lightweight tags.
 */
function pushTagsIfRequested(work, options, annotatedTags, lightweightTags) {
  if ((options.pushTags ?? true) && annotatedTags.length + lightweightTags.length > 0) {
    git(work, ["push", "origin", "--tags"])
  }
}

/**
 * Seeds the fake registry, defaulting to treating the latest annotated tag as published.
 * @param {string} registryFile The registry JSON path.
 * @param {ScenarioOptions} options The scenario options.
 * @param {string[]} annotatedTags The annotated tags.
 */
function seedRegistry(registryFile, options, annotatedTags) {
  const published = options.published ?? autoSeedPublished(options.name, annotatedTags)

  writeFileSync(registryFile, JSON.stringify(published))
}

/**
 * Sets up a real temporary Git work repo wired to a bare origin, plus the fake npm and logging git
 * shim and a seeded fake registry, so a release can be exercised end to end and inspected afterwards.
 * @param {ScenarioOptions} [options] The scenario options.
 * @returns {ScenarioContext} The scenario context.
 */
function setupRelease(options = {}) {
  const annotatedTags = options.annotatedTags ?? []
  const lightweightTags = options.lightweightTags ?? []
  const paths = createWorkspace()

  writeFakeBins(paths.fakeBin)
  initRepositories(paths)
  commitFixture(paths.work, paths.origin, options)
  tagCommits(paths.work, annotatedTags, lightweightTags)
  addLaterCommitIfRequested(paths.work, options)
  pushTagsIfRequested(paths.work, options, annotatedTags, lightweightTags)
  seedRegistry(paths.registryFile, options, annotatedTags)

  return {...paths, realGit}
}

/**
 * Sets up a scenario, runs the body against it, and always cleans up the workspace afterwards.
 * @param {ScenarioOptions} options The scenario options.
 * @param {(context: ScenarioContext) => void} body The test body.
 */
function withRelease(options, body) {
  const context = setupRelease(options)

  try {
    body(context)
  } finally {
    rmSync(context.workspace, {force: true, recursive: true})
  }
}

/**
 * Async counterpart to `withRelease` for subprocess tests.
 * @param {ScenarioOptions} options The scenario options.
 * @param {(context: ScenarioContext) => Promise<void>} body The async test body.
 */
async function withReleaseAsync(options, body) {
  const context = setupRelease(options)

  try {
    await body(context)
  } finally {
    rmSync(context.workspace, {force: true, recursive: true})
  }
}

/**
 * Normalizes a failed CLI invocation into the same shape as a successful one.
 * @param {unknown} error The error execFileSync threw.
 * @returns {{failure: Error & {status?: number}, stdout: string, stderr: string, output: string}} The run result.
 */
function failureResult(error) {
  const failure = /** @type {Error & {status?: number, stdout?: string, stderr?: string}} */ (error)
  const stdout = String(failure.stdout ?? "")
  const stderr = String(failure.stderr ?? "")

  return {failure, stdout, stderr, output: `${stdout}${stderr}`}
}

/**
 * Builds the shared CLI environment for synchronous and signaled subprocess tests.
 * @param {ScenarioContext} context The scenario context.
 * @param {Record<string, string>} [extra] Additional environment controls.
 * @returns {Record<string, string | undefined>} The subprocess environment.
 */
function cliEnvironment(context, extra = {}) {
  return {
    ...process.env,
    PATH: `${context.fakeBin}:${process.env.PATH}`,
    COMMAND_LOG: context.commandLog,
    REGISTRY_FILE: context.registryFile,
    GITHUB_RELEASES_FILE: context.githubReleasesFile,
    NPM_VISIBILITY_STATE_FILE: context.visibilityStateFile,
    REAL_GIT: context.realGit,
    GIT_ORIGIN_PATH: context.origin,
    GIT_ORIGIN_URL: "git@github.com:fixture-owner/fixture-repository.git",
    ...extra
  }
}

/**
 * Runs the release CLI in the scenario's work repo with the fake npm and logging git shim on PATH.
 * @param {ScenarioContext} context The scenario context.
 * @param {{resume?: boolean, args?: string[], env?: Record<string, string>}} [runOptions] The run controls.
 * @returns {{failure?: Error & {status?: number}, stdout: string, stderr: string, output: string}} The run result.
 */
function runCli(context, runOptions = {}) {
  const argv = runOptions.args ?? (runOptions.resume ? ["--resume"] : [])
  const env = cliEnvironment(context, runOptions.env)

  try {
    const stdout = execFileSync(process.execPath, [releasePatchBin, ...argv], {cwd: context.work, env, encoding: "utf8", stdio: "pipe"})

    return {failure: undefined, stdout, stderr: "", output: stdout}
  } catch (error) {
    return failureResult(error)
  }
}

/**
 * Waits until a lifecycle fixture records that the CLI is blocked inside it.
 * @param {string} path Marker path.
 * @returns {Promise<void>} Resolves when the marker exists.
 */
function waitForMarker(path) {
  const deadline = Date.now() + 10_000

  return new Promise((resolvePromise, rejectPromise) => {
    /** Checks for the marker until the bounded deadline. */
    function check() {
      if (existsSync(path)) {
        resolvePromise()
      } else if (Date.now() >= deadline) {
        rejectPromise(new Error(`timed out waiting for lifecycle marker ${path}`))
      } else {
        setTimeout(check, 10)
      }
    }

    check()
  })
}

/**
 * Collects a spawned CLI's output and exact process termination status.
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child Spawned CLI.
 * @returns {Promise<{code: number | null, signal: string | null, output: string}>} Completion result.
 */
function collectChildResult(child) {
  let output = ""

  child.stdout.on("data", (chunk) => { output += String(chunk) })
  child.stderr.on("data", (chunk) => { output += String(chunk) })

  return new Promise((resolvePromise, rejectPromise) => {
    child.once("error", rejectPromise)
    child.once("close", (code, signal) => resolvePromise({code, signal, output}))
  })
}

/**
 * Delivers the requested signal or fails the test immediately.
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child Spawned CLI.
 * @param {TestTerminationSignal} signal Signal to deliver.
 */
function deliverTestSignal(child, signal) {
  if (!child.kill(signal)) throw new Error(`could not deliver ${signal} to resume process`)
}

/**
 * Releases a paused fake lifecycle and stops a child that did not exit as expected.
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child Spawned CLI.
 * @param {string} releasePause Pause-release path.
 */
function releasePausedChild(child, releasePause) {
  if (!existsSync(releasePause)) writeFileSync(releasePause, "continue\n")
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
}

/**
 * Signals resume while its fake npm child is paused at an exact lifecycle stage, then releases that
 * child so a deferring parent can finish cleanup and preserve signal termination semantics.
 * @param {ScenarioContext} context The scenario context.
 * @param {TestTerminationSignal} signal Signal to deliver directly to the CLI process.
 * @param {string} stage Fake npm lifecycle stage.
 * @param {Record<string, string>} [extraEnv] Additional fixture controls.
 * @returns {Promise<{code: number | null, signal: string | null, output: string}>} CLI result.
 */
async function signalResumeAt(context, signal, stage, extraEnv = {}) {
  const marker = join(context.workspace, `${stage}-paused`)
  const releasePause = join(context.workspace, `${stage}-continue`)
  const child = spawn(process.execPath, [releasePatchBin, "--resume"], {
    cwd: context.work,
    env: cliEnvironment(context, {
      ...extraEnv,
      NPM_PAUSE_AT: stage,
      NPM_PAUSE_MARKER: marker,
      NPM_PAUSE_RELEASE: releasePause
    }),
    stdio: "pipe"
  })
  const completion = collectChildResult(child)

  try {
    await waitForMarker(marker)
    deliverTestSignal(child, signal)
    writeFileSync(releasePause, "continue\n")

    return await completion
  } finally {
    releasePausedChild(child, releasePause)
  }
}

/**
 * Reads the recorded command log.
 * @param {ScenarioContext} context The scenario context.
 * @returns {string[]} The recorded command lines.
 */
function commandsOf(context) {
  if (!existsSync(context.commandLog)) return []

  return readFileSync(context.commandLog, "utf8").trim().split("\n").filter(Boolean)
}

/**
 * Truncates the command log so a follow-up run can be inspected in isolation.
 * @param {ScenarioContext} context The scenario context.
 */
function clearCommands(context) {
  writeFileSync(context.commandLog, "")
}

/**
 * Reads the fake registry's published specs.
 * @param {ScenarioContext} context The scenario context.
 * @returns {string[]} The published `name@version` specs.
 */
function registryOf(context) {
  return JSON.parse(readFileSync(context.registryFile, "utf8"))
}

/**
 * Reads the fake GitHub release collection.
 * @param {ScenarioContext} context The scenario context.
 * @returns {Array<{tag_name: string, name: string, draft: boolean, prerelease: boolean}>} Releases.
 */
function githubReleasesOf(context) {
  if (!existsSync(context.githubReleasesFile)) return []

  return JSON.parse(readFileSync(context.githubReleasesFile, "utf8"))
}

/**
 * Runs a release expected to succeed and returns the recorded command log.
 * @param {ScenarioContext} context The scenario context.
 * @param {{resume?: boolean, args?: string[], env?: Record<string, string>}} [runOptions] The run controls.
 * @returns {string[]} The recorded command lines.
 */
function release(context, runOptions = {}) {
  const result = runCli(context, runOptions)

  assert.equal(result.failure, undefined, `expected the release to succeed:\n${result.output}`)

  return commandsOf(context)
}

/**
 * Runs a release expected to be blocked, asserting it matched a message and mutated nothing.
 * @param {ScenarioContext} context The scenario context.
 * @param {RegExp} pattern The message the failure must match.
 * @param {{resume?: boolean, args?: string[], env?: Record<string, string>}} [runOptions] The run controls.
 * @returns {string} The failing output.
 */
function assertBlocked(context, pattern, runOptions = {}) {
  const {failure, output} = runCli(context, runOptions)

  assert.ok(failure, "expected the release to be blocked")
  assert.match(output, pattern)
  assertNoReleaseMutations(commandsOf(context))

  return output
}

/**
 * Finds the single `npm version <x>` command in the log.
 * @param {string[]} commands The command lines invoked by the CLI.
 * @returns {string} The npm version command line.
 */
function versionCommand(commands) {
  const command = commands.find((line) => line.startsWith("npm version "))

  assert.ok(command, "expected an npm version command")

  return command
}

/**
 * Finds the single atomic `git push` command in the log.
 * @param {string[]} commands The command lines invoked by the CLI.
 * @returns {string} The git push command line.
 */
function pushCommand(commands) {
  const command = commands.find((line) => line.startsWith("git push --atomic"))

  assert.ok(command, "expected a git push command")

  return command
}

// A release "mutation" is any command that writes the version, records the release commit/tag, or
// pushes/publishes it. `git tag -a` (not the read-only enumeration) and `npm publish` (including its
// `--dry-run` gate) both count, so nothing irreversible may run before the preflights succeed.
const releaseMutationPrefixes = ["npm version ", "git commit", "git tag -a", "git push", "npm publish", "gh release create"]

/**
 * Reports whether a recorded command is a release-producing mutation.
 * @param {string} command A single recorded command line.
 * @returns {boolean} Whether the command mutates release state.
 */
function isReleaseMutation(command) {
  return releaseMutationPrefixes.some((prefix) => command.startsWith(prefix))
}

/**
 * Asserts that no release-producing mutation ran (used when a preflight must abort before side effects).
 * @param {string[]} commands The command lines invoked by the CLI.
 */
function assertNoReleaseMutations(commands) {
  const mutation = commands.find(isReleaseMutation)

  assert.equal(mutation, undefined, `no release mutation may run before the preflights succeed, saw: ${mutation}`)
}

/**
 * Asserts a single explicit build ran, after the version bump.
 * @param {string[]} commands The command lines invoked by the CLI.
 */
function assertSingleExplicitBuildAfterVersion(commands) {
  assertRanOnce(commands, "npm run build")
  assert.ok(commands.indexOf(versionCommand(commands)) < commands.indexOf("npm run build"))
}

/**
 * Reports whether the CLI recorded any command with the given prefix.
 * @param {string[]} commands The command lines invoked by the CLI.
 * @param {string} prefix The command prefix to search for.
 * @returns {boolean} Whether a matching command exists.
 */
function ranCommand(commands, prefix) {
  return commands.some((command) => command.startsWith(prefix))
}

/**
 * Asserts a command ran exactly once.
 * @param {string[]} commands The command lines invoked by the CLI.
 * @param {string} command The exact command that must appear once.
 */
function assertRanOnce(commands, command) {
  assert.deepEqual(commands.filter((line) => line === command), [command])
}

/**
 * Lists the files touched by a commit.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} ref The commit-ish to inspect.
 * @returns {string[]} The changed file paths.
 */
function committedFiles(context, ref) {
  return git(context.work, ["diff-tree", "--no-commit-id", "--name-only", "-r", ref]).trim().split("\n").filter(Boolean)
}

/**
 * Resolves a commit-ish to a SHA in the given repo.
 * @param {string} cwd The repository path.
 * @param {string} ref The commit-ish.
 * @returns {string} The resolved SHA.
 */
function revParse(cwd, ref) {
  return git(cwd, ["rev-parse", ref]).trim()
}

test("defines a self-release script that runs the local CLI", () => {
  assert.equal(projectPackageJson.scripts["release:patch"], "node bin/release-patch.js")
})

test("fetches authoritative master history before the CI changed-file audit", () => {
  assert.equal(
    projectPackageJson.scripts["fallow:ci"],
    "git fetch --no-tags --depth=2147483647 origin master:refs/remotes/origin/master && " +
      "fallow audit --base origin/master --gate new-only --quiet"
  )
})

test("runs an explicit build when only publish lifecycle scripts build", () => {
  withRelease({
    scripts: {build: "tsc", prepare: "npm run build", prepublishOnly: "npm run clean && npm run build"},
    packageLock: true,
    annotatedTags: ["v1.0.0"]
  }, (context) => {
    const commands = release(context)

    assertRanOnce(commands, "npm run build")
    assert.ok(commands.indexOf("npm run build") < commands.indexOf(pushCommand(commands)))
  })
})

test("does not run an explicit build when version lifecycle scripts build", () => {
  withRelease({scripts: {build: "tsc", version: "npm run build"}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assert.equal(release(context).includes("npm run build"), false)
  })
})

test("installs dependencies after syncing master and before versioning", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const commands = release(context)

    assertRanOnce(commands, "npm install")
    assert.ok(commands.indexOf("git merge --ff-only origin/master") < commands.indexOf("npm install"))
    assert.ok(commands.indexOf("npm install") < commands.indexOf(versionCommand(commands)))
  })
})

test("runs normal install when npm shrinkwrap exists", () => {
  withRelease({scripts: {}, shrinkwrap: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const commands = release(context)

    assertRanOnce(commands, "npm install")
    assert.equal(commands.includes("npm install --no-package-lock"), false)
  })
})

test("runs one explicit build after bumping the version when no release lifecycle script builds", () => {
  withRelease({scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertSingleExplicitBuildAfterVersion(release(context))
  })
})

test("runs an explicit build when only preversion builds", () => {
  withRelease({scripts: {build: "tsc", preversion: "npm run build"}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertSingleExplicitBuildAfterVersion(release(context))
  })
})

test("does not require a package lock when none exists", () => {
  withRelease({scripts: {}, annotatedTags: ["v1.0.0"]}, (context) => {
    const commands = release(context)

    assert.ok(commands.includes("npm install --no-package-lock"))
    assert.ok(commands.includes("git add package.json"))
    assert.equal(commands.includes("git add package-lock.json"), false)
  })
})

test("fetches origin's authoritative tag set before calculating the next version", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.1"]}, (context) => {
    const commands = release(context)
    const fetch = "git fetch origin --tags --prune --prune-tags --force"

    assert.ok(commands.includes(fetch), "a normal release must sync tags authoritatively from origin")
    assert.ok(commands.indexOf(fetch) < commands.indexOf(versionCommand(commands)))
  })
})

test("a normal release treats origin as authoritative and ignores a stale local-only annotated tag", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    // A higher annotated tag that exists locally but was never pushed to origin must neither drive
    // nor block the next-version derivation; only origin's tag set is authoritative.
    git(context.work, ["tag", "-a", "v9.9.9", "-m", "v9.9.9"])

    const commands = release(context)

    assert.ok(commands.includes("npm version 1.0.1 --no-git-tag-version"), "must derive from origin's v1.0.0")
    assert.equal(ranCommand(commands, "npm version 9.9."), false, "the local-only v9.9.9 must never drive derivation")
    // The stale local-only tag is pruned during the sync so it can never poison a later derivation.
    assert.equal(git(context.work, ["tag", "-l", "v9.9.9"]).trim(), "", "origin is authoritative: the local-only tag is removed")
    assert.ok(registryOf(context).includes("fixture-package@1.0.1"))
  })
})

test("derives the next patch version from the latest annotated tag and ignores package.json", () => {
  withRelease({version: "9.9.9", scripts: {}, packageLock: true, annotatedTags: ["v1.2.3", "v1.2.5", "v1.1.9", "v1.2.4"]}, (context) => {
    const commands = release(context)

    assert.ok(commands.includes("npm version 1.2.6 --no-git-tag-version"))
    assert.equal(ranCommand(commands, "npm version 9.9."), false)
  })
})

test("never derives the version from npm's implicit patch keyword", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"]}, (context) => {
    assert.equal(ranCommand(release(context), "npm version patch"), false)
  })
})

test("uses the derived version when updating package.json without creating a git tag", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"]}, (context) => {
    assert.ok(release(context).includes("npm version 2.0.1 --no-git-tag-version"))
  })
})

test("ignores a higher lightweight tag and derives from the latest annotated tag", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], lightweightTags: ["v9.9.9"]}, (context) => {
    const commands = release(context)

    // The annotated v1.0.0 is authoritative even though a lightweight v9.9.9 sorts higher.
    assert.ok(commands.includes("npm version 1.0.1 --no-git-tag-version"))
    assert.equal(ranCommand(commands, "npm version 9.9."), false)
    assert.ok(registryOf(context).includes("fixture-package@1.0.1"))
  })
})

test("creates an annotated release tag that targets the exact release commit", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"]}, (context) => {
    const commands = release(context)
    const commitIndex = commands.findIndex((command) => command.startsWith("git commit"))
    const tagIndex = commands.indexOf("git tag -a v2.0.1 -m v2.0.1")

    assert.ok(commitIndex >= 0 && tagIndex >= 0, "expected a commit and an annotated tag")
    assert.ok(commitIndex < tagIndex, "the tag must be created after the release commit")

    // The created tag is a real annotated tag object pointing at the release commit (HEAD of master).
    assert.equal(git(context.work, ["cat-file", "-t", "v2.0.1"]).trim(), "tag")
    assert.equal(revParse(context.work, "v2.0.1^{commit}"), revParse(context.work, "HEAD"))
  })
})

test("pushes the release commit and exact tag atomically in a single non-force push", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"]}, (context) => {
    const commands = release(context)

    assert.deepEqual(commands.filter((command) => command.startsWith("git push --atomic")), ["git push --atomic origin master v2.0.1"])
    assert.ok(commands.indexOf("git tag -a v2.0.1 -m v2.0.1") < commands.indexOf("git push --atomic origin master v2.0.1"))
    // No push may force: the authoritative tag *fetch* uses --force to mirror origin, but a push never does.
    const pushes = commands.filter((command) => command.startsWith("git push"))

    assert.equal(pushes.some((command) => /(?:^|\s)(?:--force|-f|--force-with-lease)(?:\s|$)/u.test(command)), false)

    // The bare origin now carries the exact annotated tag on the pushed commit.
    assert.equal(git(context.origin, ["cat-file", "-t", "v2.0.1"]).trim(), "tag")
    assert.equal(revParse(context.origin, "v2.0.1^{commit}"), revParse(context.origin, "master"))
  })
})

test("publishes and then verifies the exact published version from the registry", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const commands = release(context)
    const publishIndex = commands.indexOf("npm publish")
    const verifyIndex = commands.lastIndexOf("npm view my-pkg@2.0.1 version")

    assert.ok(publishIndex >= 0 && verifyIndex >= 0, "expected a publish and an exact registry lookup")
    assert.ok(publishIndex < verifyIndex, "verification must run after publishing")
    assert.ok(registryOf(context).includes("my-pkg@2.0.1"))
  })
})

test("keeps checking with progress after the old ten-second registry visibility window", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const result = runCli(context, {env: {NPM_VISIBILITY_MISSES: "6"}})

    assert.equal(result.failure, undefined, `expected delayed visibility to succeed:\n${result.output}`)
    const commands = commandsOf(context)
    assert.equal(commands.filter((command) => command === "npm view my-pkg@2.0.1 version").length, 8)
    assert.deepEqual(commands.filter((command) => command.startsWith("sleep ")).slice(0, 6), [
      "sleep 1", "sleep 2", "sleep 4", "sleep 8", "sleep 15", "sleep 30"
    ])
    assert.match(result.stdout, /waiting for npm registry visibility .*attempt 6\/10.*30 seconds/u)
  })
})

test("bounds registry visibility retries and points genuinely unavailable releases to resume", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {env: {NPM_VISIBILITY_MISSES: "20"}})
    const commands = commandsOf(context)

    assert.ok(failure, "expected visibility verification to stop at its bounded limit")
    assert.equal(commands.filter((command) => command === "npm view my-pkg@2.0.1 version").length, 11)
    assert.deepEqual(commands.filter((command) => command.startsWith("sleep ")), [
      "sleep 1", "sleep 2", "sleep 4", "sleep 8", "sleep 15", "sleep 30", "sleep 30", "sleep 30", "sleep 30"
    ])
    assert.match(output, /did not become visible on npm after 10 attempts over 150 seconds/u)
    assert.match(output, /release-patch --resume/u)
  })
})

test("fails closed when a visibility retry changes from not-found to an ambiguous registry error", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {
      env: {NPM_VISIBILITY_MISSES: "1", NPM_VISIBILITY_ERROR_AFTER_MISSES: "1"}
    })
    const commands = commandsOf(context)

    assert.ok(failure, "an ambiguous registry failure must stop verification")
    assert.match(output, /could not determine whether my-pkg@2\.0\.1 is already published/u)
    assert.deepEqual(commands.filter((command) => command.startsWith("sleep ")), ["sleep 1"])
    assert.equal(commands.filter((command) => command === "npm view my-pkg@2.0.1 version").length, 3)
  })
})

test("commits package.json, the lockfile and the shrinkwrap together as the release commit", () => {
  withRelease({scripts: {}, packageLock: true, shrinkwrap: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const commands = release(context)

    for (const file of versionManifestFiles) assert.ok(commands.includes(`git add ${file}`), `expected to stage ${file}`)

    assert.deepEqual([...committedFiles(context, "HEAD")].sort(), [...versionManifestFiles].sort())
    // The working tree is clean after the release: nothing stray leaked outside the intended commit.
    assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "")
  })
})

test("runs a publish dry-run before the release commit and tag and the real publish after the push", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const commands = release(context)
    const dryRunIndex = commands.indexOf("npm publish --dry-run")
    const commitIndex = commands.findIndex((command) => command.startsWith("git commit"))
    const tagIndex = commands.indexOf("git tag -a v2.0.1 -m v2.0.1")
    const pushIndex = commands.indexOf("git push --atomic origin master v2.0.1")
    const publishIndex = commands.indexOf("npm publish")

    // The dry-run must precede the commit and tag so a failure leaves no local tag to poison derivation.
    assert.ok(dryRunIndex >= 0 && dryRunIndex < commitIndex, "the dry-run must gate the release commit")
    assert.ok(dryRunIndex < tagIndex, "the dry-run must gate the release tag")
    assert.ok(tagIndex < pushIndex, "the tag must exist before the push")
    assert.ok(pushIndex < publishIndex, "the real publish must run only after the push succeeds")
  })
})

test("synchronizes master with a fast-forward-only merge so no merge release commit is invented", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"]}, (context) => {
    const commands = release(context)

    assert.ok(commands.includes("git merge --ff-only origin/master"), "expected a fast-forward-only sync")
    assert.equal(commands.includes("git merge origin/master"), false, "a permissive merge must never be used")
    assert.ok(commands.indexOf("git checkout master") < commands.indexOf("git merge --ff-only origin/master"))
  })
})

test("validates the manifest after syncing master, before any release mutation", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const commands = release(context)
    const syncIndex = commands.indexOf("git merge --ff-only origin/master")
    const firstMutationIndex = commands.findIndex(isReleaseMutation)

    assert.ok(syncIndex >= 0 && firstMutationIndex >= 0, "expected a sync and a mutation")
    assert.ok(syncIndex < firstMutationIndex, "master must be synced before any release mutation")
  })
})

test("checks the registry for the exact next version before any release mutation", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const commands = release(context)
    const preflightIndex = commands.indexOf("npm view my-pkg@2.0.1 version")
    const firstMutationIndex = commands.findIndex(isReleaseMutation)

    assert.ok(preflightIndex >= 0 && firstMutationIndex >= 0, "expected a preflight and a mutation")
    assert.ok(preflightIndex < firstMutationIndex, "the duplicate preflight must run before any mutation")
  })
})

test("treats a stable E404 lookup as available and proceeds to publish", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    const commands = release(context)

    assert.ok(commands.includes("npm view my-pkg@2.0.1 version"), "expected the next-version preflight to run")
    assert.ok(commands.includes("npm version 2.0.1 --no-git-tag-version"), "an E404 must allow the version write")
    assert.ok(commands.includes("npm publish"), "an E404 must allow the release to publish")
  })
})

test("ignored build output does not trip the stray-change guard", () => {
  withRelease({scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v1.0.0"], gitignore: "node_modules\ngenerated.log\n"}, (context) => {
    // generated.log is ignored, so the release proceeds to tag, push and publish despite the build output.
    release(context, {env: {BUILD_IGNORED_FILE: "generated.log"}})
    assert.ok(registryOf(context).includes("fixture-package@1.0.1"))
  })
})

test("fails with an actionable bootstrap message when no valid release tag exists", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: []}, (context) => {
    const output = assertBlocked(context, /could not find a valid vX\.Y\.Z release tag/u)

    assert.match(output, /--bootstrap-published X\.Y\.Z --expected-git-head <SHA>/u)
    assert.match(output, /git tag -a v0\.0\.0 -m v0\.0\.0/u)
    assert.match(output, /--resume/u)
  })
})

test("fails with an actionable message when only malformed or non-semver tags exist", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["banana", "v1.2", "1.2.3", "vX.Y.Z", "v1.2.3-rc.1"]}, (context) => {
    assertBlocked(context, /could not find a valid vX\.Y\.Z release tag/u)
  })
})

test("rejects leading-zero version components instead of canonicalizing them", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0", "v01.9.9", "v1.00.0"]}, (context) => {
    const commands = release(context)

    assert.ok(commands.includes("npm version 1.0.1 --no-git-tag-version"))
    assert.equal(ranCommand(commands, "npm version 1.9."), false)
  })
})

test("fails when the only tags carry leading-zero components", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v01.2.3", "v1.02.3", "v1.2.03"]}, (context) => {
    assertBlocked(context, /could not find a valid vX\.Y\.Z release tag/u)
  })
})

test("fails clearly when the latest tag's version component exceeds the safe integer range", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.9007199254740993"]}, (context) => {
    assertBlocked(context, /safe integer/u)
  })
})

test("fails clearly when the latest patch is at the safe integer limit and cannot be incremented", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.9007199254740991"], published: ["fixture-package@1.0.9007199254740991"]}, (context) => {
    assertBlocked(context, /safe integer/u)
  })
})

test("fails with an actionable message when package.json declares no name", () => {
  withRelease({name: null, scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertBlocked(context, /package\.json is missing a valid "name"/u)
  })
})

test("fails with an actionable message when the package name is only whitespace", () => {
  withRelease({name: "   ", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertBlocked(context, /package\.json is missing a valid "name"/u)
  })
})

test("rejects a syntactically invalid npm package name using npm's own name grammar", () => {
  withRelease({name: "Invalid Name", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertBlocked(context, /is not a valid npm package name/u)
  })
})

test("accepts a valid scoped package name and publishes it", () => {
  withRelease({name: "@scope/pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["@scope/pkg@1.0.0"]}, (context) => {
    release(context)
    assert.ok(registryOf(context).includes("@scope/pkg@1.0.1"))
  })
})

test("refuses to release a package marked private without pushing or publishing", () => {
  withRelease({name: "secret-pkg", private: true, scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const output = assertBlocked(context, /marked "private": true and cannot be published/u)

    assert.match(output, /secret-pkg/u)
  })
})

test("refuses to release when the working tree has uncommitted changes", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    writeFileSync(join(context.work, "uncommitted.txt"), "dirty\n")
    assertBlocked(context, /working tree has uncommitted changes/u)
  })
})

test("rejects unknown CLI arguments before doing anything", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertBlocked(context, /unknown argument "--bogus"/u, {args: ["--bogus"]})
  })
})

/**
 * Writes an npm config fixture so the credential scan follows a known file instead of whatever npm
 * config the machine running the suite happens to have.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} contents The npmrc contents.
 * @returns {string} The fixture path.
 */
function npmConfigFixture(context, contents) {
  const path = join(context.workspace, `npmrc-${npmConfigFixtureCounter}`)

  npmConfigFixtureCounter += 1
  writeFileSync(path, contents)

  return path
}

let npmConfigFixtureCounter = 0

const npmRegistryOnlyConfig = "registry=https://registry.npmjs.org/\n"

/**
 * Reads the registry key the fake npm saw a scoped credential configured under, or null when npm was
 * handed none. Only the key is ever recorded, never a value.
 * @param {ScenarioContext} context The scenario context.
 * @param {Record<string, string>} env The CLI environment carrying REGISTRY_AUTH_MARKER.
 * @returns {{authKey: string | null, output: string}} The configured registry key and the CLI output.
 */
function configuredRegistryAuthKey(context, env) {
  const marker = join(context.workspace, "registry-auth-key")
  const result = runCli(context, {env: {...env, REGISTRY_AUTH_MARKER: marker}})

  return {authKey: existsSync(marker) ? readFileSync(marker, "utf8").trim() || null : null, output: result.output}
}

test("a configured npm credential is not replaced by an interactive login when npm's account endpoints refuse it", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const userconfig = npmConfigFixture(context, "//registry.npmjs.org/:_authToken=granular-token-value\n")
    const result = runCli(context, {env: {NPM_WHOAMI_FAIL: "1", FAKE_USERCONFIG_PATH: userconfig, FAKE_GLOBALCONFIG_PATH: "", NPM_TOKEN: "", NODE_AUTH_TOKEN: ""}})
    const commands = commandsOf(context)

    assert.equal(result.failure, undefined, `a granular token must reach publication:\n${result.output}`)
    assert.equal(ranCommand(commands, "npm login"), false, "a refused account endpoint must not fall into an interactive login")
    assert.match(result.output, /publication of my-pkg decides whether it works/u)
    assert.ok(registryOf(context).includes("my-pkg@1.0.1"))
  })
})

test("an environment token configures npm auth for the selected publish registry", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const token = "npm-token-value-must-never-be-printed"
    const userconfig = npmConfigFixture(context, npmRegistryOnlyConfig)
    const authKey = configuredRegistryAuthKey(context, {NPM_WHOAMI_FAIL: "1", FAKE_USERCONFIG_PATH: userconfig, FAKE_GLOBALCONFIG_PATH: "", NPM_TOKEN: token, NODE_AUTH_TOKEN: ""})
    const result = runCli(context, {env: {NPM_WHOAMI_FAIL: "1", FAKE_USERCONFIG_PATH: userconfig, FAKE_GLOBALCONFIG_PATH: "", NPM_TOKEN: token, NODE_AUTH_TOKEN: ""}})

    assert.equal(authKey.authKey, "//registry.npmjs.org/:_authToken", "npm must be handed the token under its own per-registry config key")
    assert.equal(result.failure, undefined, `the configured registry must authenticate the release:\n${result.output}`)
    assert.equal(result.output.includes(token), false, "a registry credential must never reach the CLI's output")
    assert.equal(ranCommand(commandsOf(context), "npm login"), false)
  })
})

test("a scoped package's registry is the one the credential is configured for", () => {
  withRelease({name: "@acme/pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["@acme/pkg@1.0.0"]}, (context) => {
    const userconfig = npmConfigFixture(context, npmRegistryOnlyConfig)
    const authKey = configuredRegistryAuthKey(context, {
      NPM_WHOAMI_FAIL: "1",
      FAKE_USERCONFIG_PATH: userconfig,
      FAKE_GLOBALCONFIG_PATH: "",
      "FAKE_NPM_CONFIG_@acme:registry": "https://npm.acme.example.com/",
      NPM_TOKEN: "npm-token-value",
      NODE_AUTH_TOKEN: ""
    })

    assert.equal(authKey.authKey, "//npm.acme.example.com/:_authToken", `the credential must follow the registry npm selects for the scope; CLI output:\n${authKey.output}`)
  })
})

test("a credential npm already scopes to the publish registry is not overridden by an environment token", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const userconfig = npmConfigFixture(context, "registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=operator-scoped-token\n")
    const authKey = configuredRegistryAuthKey(context, {
      NPM_WHOAMI_FAIL: "1",
      FAKE_USERCONFIG_PATH: userconfig,
      FAKE_GLOBALCONFIG_PATH: "",
      NPM_TOKEN: "environment-token",
      NODE_AUTH_TOKEN: ""
    })

    assert.equal(authKey.authKey, null, "existing scoped configuration must win over the environment token")
  })
})

test("a non-interactive session with no npm credential stops before any release mutation", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const userconfig = npmConfigFixture(context, npmRegistryOnlyConfig)
    const output = assertBlocked(context, /cannot answer the prompts of an interactive `npm login`/u, {
      env: {NPM_WHOAMI_FAIL: "1", FAKE_USERCONFIG_PATH: userconfig, FAKE_GLOBALCONFIG_PATH: "", NPM_TOKEN: "", NODE_AUTH_TOKEN: ""}
    })

    assert.match(output, /_authToken/u)
    assert.match(output, /NPM_TOKEN/u)
    assert.match(output, /Never place a token in the repository/u)
    assert.equal(ranCommand(commandsOf(context), "npm login"), false, "an unanswerable prompt must never be invoked")
  })
})

test("a 404 publication refusal names the package and states the status is ambiguous", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {env: {
      NPM_PUBLISH_REFUSAL: "npm error code E404\nnpm error 404 Not Found - PUT https://registry.npmjs.org/my-pkg - Not found"
    }})

    assert.ok(failure, "a refused publication must still exit non-zero")
    assert.match(output, /answered the publication request for my-pkg with 404/u)
    assert.match(output, /That status is ambiguous/u)
    assert.match(output, /revoked token answers/u)
    assert.match(output, /release-patch --resume/u)
  })
})

test("a 403 publication refusal separates a credential that may not publish the package", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {env: {
      NPM_PUBLISH_REFUSAL: "npm error code E403\nnpm error 403 Forbidden - PUT https://registry.npmjs.org/my-pkg - You do not have permission to publish \"my-pkg\""
    }})

    assert.ok(failure)
    assert.match(output, /npm refused permission to publish my-pkg \(403\)/u)
    assert.match(output, /may not publish my-pkg/u)
  })
})

test("a 401 publication refusal says the credential itself was refused", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {env: {
      NPM_PUBLISH_REFUSAL: "npm error code E401\nnpm error 401 Unauthorized - PUT https://registry.npmjs.org/my-pkg - Invalid token"
    }})

    assert.ok(failure)
    assert.match(output, /npm refused the credentials it was given \(401\) for my-pkg/u)
  })
})

/** The fixture credential the loopback registry tests publish with. It is never printed by the suite. */
const loopbackToken = "loopback-fixture-token"

/**
 * @typedef {object} LoopbackRequestRecord
 * @property {string | undefined} method The request method.
 * @property {string | null} authorization The credential the request carried.
 */

/**
 * @typedef {object} LoopbackRegistry
 * @property {string} url The registry URL a release publishes to.
 * @property {LoopbackRequestRecord[]} requests Every request the registry answered.
 * @property {() => Promise<void>} close Stops the registry.
 */

/**
 * @param {import("node:http").ServerResponse} response The response to answer.
 * @param {number} status The status to send.
 * @param {Record<string, unknown>} payload The JSON body to send.
 */
function respondLoopbackJson(response, status, payload) {
  response.writeHead(status, {"content-type": "application/json"})
  response.end(JSON.stringify(payload))
}

/**
 * @param {import("node:buffer").Buffer[]} chunks The publication body as received.
 * @returns {Record<string, unknown>} The versions the publication carried.
 */
function loopbackPublishedVersions(chunks) {
  if (chunks.length === 0) return {}

  return JSON.parse(Buffer.concat(chunks).toString("utf8")).versions ?? {}
}

/**
 * @param {string} name The package name.
 * @param {Set<string>} versions Its published versions.
 * @returns {Record<string, unknown>} A packument npm can read the versions from.
 */
function loopbackPackument(name, versions) {
  const list = [...versions]

  return {
    name,
    "dist-tags": {latest: list.at(-1)},
    versions: Object.fromEntries(list.map((version) => [version, {name, version, license: "ISC"}]))
  }
}

/**
 * @param {Map<string, Set<string>>} published Published versions per package.
 * @param {import("node:http").IncomingMessage} request The publication request.
 * @param {import("node:http").ServerResponse} response The response to answer.
 * @param {import("node:buffer").Buffer[]} chunks The request body.
 * @param {string} name The package name.
 */
function answerLoopbackPublication(published, request, response, chunks, name) {
  if (request.headers.authorization === undefined) {
    respondLoopbackJson(response, 401, {error: "authentication required"})

    return
  }

  const versions = published.get(name) ?? new Set()

  for (const version of Object.keys(loopbackPublishedVersions(chunks))) versions.add(version)
  published.set(name, versions)
  respondLoopbackJson(response, 201, {ok: true})
}

/**
 * @param {Map<string, Set<string>>} published Published versions per package.
 * @param {import("node:http").ServerResponse} response The response to answer.
 * @param {string} name The package name.
 */
function answerLoopbackLookup(published, response, name) {
  const versions = published.get(name)

  if (versions === undefined || versions.size === 0) {
    respondLoopbackJson(response, 404, {error: "[not_found] document not found"})

    return
  }

  respondLoopbackJson(response, 200, loopbackPackument(name, versions))
}

/**
 * @param {Map<string, Set<string>>} published Published versions per package.
 * @param {LoopbackRequestRecord[]} requests The record list to append to.
 * @param {import("node:http").IncomingMessage} request The request.
 * @param {import("node:http").ServerResponse} response The response.
 */
function answerLoopbackRequest(published, requests, request, response) {
  /** @type {import("node:buffer").Buffer[]} */
  const chunks = []

  request.on("data", (chunk) => chunks.push(chunk))
  request.on("end", () => {
    const name = decodeURIComponent((request.url ?? "").replace(/^\//u, ""))

    requests.push({method: request.method, authorization: request.headers.authorization ?? null})

    if (request.method === "PUT") {
      answerLoopbackPublication(published, request, response, chunks, name)

      return
    }

    answerLoopbackLookup(published, response, name)
  })
}

/**
 * Starts a loopback npm registry that records the credential every request carries and answers the
 * package lookups a release makes, so a real npm publication can be observed end to end.
 * @param {string[]} seededSpecs `name@version` specs to seed as already published.
 * @returns {Promise<LoopbackRegistry>} The running registry.
 */
async function startLoopbackRegistry(seededSpecs) {
  const published = new Map()

  for (const spec of seededSpecs) {
    const boundary = spec.lastIndexOf("@")
    const versions = published.get(spec.slice(0, boundary)) ?? new Set()

    versions.add(spec.slice(boundary + 1))
    published.set(spec.slice(0, boundary), versions)
  }

  /** @type {LoopbackRequestRecord[]} */
  const requests = []
  const server = createServer((request, response) => answerLoopbackRequest(published, requests, request, response))

  await /** @type {Promise<void>} */ (new Promise((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen())))
  const address = /** @type {import("node:net").AddressInfo} */ (server.address())

  return {
    url: `http://127.0.0.1:${address.port}/`,
    requests,
    close: () => /** @type {Promise<void>} */ (new Promise((resolveClose, rejectClose) => {
      server.close((error) => error === undefined ? resolveClose() : rejectClose(error))
    }))
  }
}

/**
 * Runs the CLI with the real npm and the real git against a loopback registry, with npm's user and global
 * config isolated in the scenario workspace so the suite never depends on the machine running it.
 * The CLI must be spawned, not run synchronously: the loopback registry is served by this test process,
 * so a blocking call would stop it from answering the publication request.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} registryUrl The loopback registry URL.
 * @param {Record<string, string>} [env] Additional environment controls.
 * @param {string[]} [args] CLI arguments.
 * @returns {Promise<{code: number | null, output: string}>} Completion result.
 */
async function runCliAgainstLoopback(context, registryUrl, env = {}, args = []) {
  const fullEnv = cliEnvironment(context, {
    PATH: process.env.PATH ?? "",
    NPM_CONFIG_REGISTRY: registryUrl,
    NPM_CONFIG_USERCONFIG: npmConfigFixture(context, ""),
    NPM_CONFIG_GLOBALCONFIG: npmConfigFixture(context, ""),
    NPM_CONFIG_CACHE: join(context.workspace, "npm-cache"),
    NPM_CONFIG_AUDIT: "false",
    NPM_CONFIG_FUND: "false",
    NPM_TOKEN: "",
    NODE_AUTH_TOKEN: "",
    ...env
  })

  return collectChildResult(spawn(process.execPath, [releasePatchBin, ...args], {cwd: context.work, env: fullEnv}))
}

/**
 * Finds the publication request a loopback registry received.
 * @param {LoopbackRequestRecord[]} requests Recorded requests.
 * @returns {LoopbackRequestRecord | undefined} The publication request, if any.
 */
function publicationRequest(requests) {
  return requests.find((record) => record.method === "PUT")
}

test("a real npm publication carries the bearer credential configured for the publish registry", async () => {
  const registry = await startLoopbackRegistry(["loopback-pkg@1.0.0"])

  try {
    await withReleaseAsync({name: "loopback-pkg", scripts: {}, annotatedTags: ["v1.0.0"]}, async (context) => {
      const result = await runCliAgainstLoopback(context, registry.url, {NPM_TOKEN: loopbackToken})

      assert.equal(result.code, 0, `the environment credential must publish:\n${result.output}`)
      assert.equal(publicationRequest(registry.requests)?.authorization, `Bearer ${loopbackToken}`)
      assert.equal(result.output.includes(loopbackToken), false, "the credential must never reach the CLI output")
    })
  } finally {
    await registry.close()
  }
})

test("the resume path carries the same bearer credential through a real npm publication", async () => {
  const registry = await startLoopbackRegistry([])

  try {
    await withReleaseAsync({name: "loopback-pkg", scripts: {}, version: "1.0.1", annotatedTags: ["v1.0.1"], published: []}, async (context) => {
      const result = await runCliAgainstLoopback(context, registry.url, {NPM_TOKEN: loopbackToken}, ["--resume"])

      assert.equal(result.code, 0, `the resumed release must publish:\n${result.output}`)
      assert.equal(publicationRequest(registry.requests)?.authorization, `Bearer ${loopbackToken}`)
    })
  } finally {
    await registry.close()
  }
})

test("a credential already scoped to the publish registry in npm config is the one a real publication carries", async () => {
  const registry = await startLoopbackRegistry(["loopback-pkg@1.0.0"])

  try {
    await withReleaseAsync({name: "loopback-pkg", scripts: {}, annotatedTags: ["v1.0.0"]}, async (context) => {
      const scopedToken = "operator-scoped-token"
      const scopedKey = `//${new URL(registry.url).host}${new URL(registry.url).pathname}`
      const result = await runCliAgainstLoopback(context, registry.url, {
        NPM_CONFIG_USERCONFIG: npmConfigFixture(context, `registry=${registry.url}\n${scopedKey}:_authToken=${scopedToken}\n`),
        NPM_TOKEN: loopbackToken
      })

      assert.equal(result.code, 0, `the scoped credential must publish:\n${result.output}`)
      assert.equal(publicationRequest(registry.requests)?.authorization, `Bearer ${scopedToken}`, "npm config scoped to the registry must win over the environment token")
    })
  } finally {
    await registry.close()
  }
})

test("a real npm run with no credential at all aborts before attempting any publication", async () => {
  const registry = await startLoopbackRegistry(["loopback-pkg@1.0.0"])

  try {
    await withReleaseAsync({name: "loopback-pkg", scripts: {}, annotatedTags: ["v1.0.0"]}, async (context) => {
      const result = await runCliAgainstLoopback(context, registry.url)

      assert.notEqual(result.code, 0, "an unauthenticated non-interactive release must fail")
      assert.match(result.output, /cannot answer the prompts of an interactive `npm login`/u)
      assert.equal(publicationRequest(registry.requests), undefined, "no publication request may be attempted")
    })
  } finally {
    await registry.close()
  }
})

/**
 * Commits one package manifest revision in a release scenario.
 * @param {ScenarioContext} context The scenario context.
 * @param {{name: string, version: string, scripts: Record<string, string>}} manifest Package manifest.
 * @param {string} message Commit message.
 * @returns {string} New commit SHA.
 */
function commitScenarioManifest(context, manifest, message) {
  writeFileSync(join(context.work, "package.json"), JSON.stringify(manifest, null, 2) + "\n")
  git(context.work, ["add", "package.json"])
  git(context.work, ["commit", "-m", message])

  return revParse(context.work, "HEAD")
}

/**
 * Adds an untagged published baseline commit followed by newer development on master.
 * @param {ScenarioContext} context The scenario context.
 * @param {{name?: string, baselineName?: string, baselineVersion?: string, currentVersion?: string, currentScripts?: Record<string, string>}} [options] Fixture values.
 * @returns {string} The untagged baseline commit SHA.
 */
function addUntaggedPublishedBaseline(context, options) {
  const fixture = Object.assign({name: "my-pkg", baselineName: "my-pkg", baselineVersion: "0.5.10", currentVersion: "0.6.0", currentScripts: {}}, options)
  const name = fixture.name
  const baselineVersion = fixture.baselineVersion

  const baselineHead = commitScenarioManifest(
    context,
    {name: fixture.baselineName, version: baselineVersion, scripts: {}},
    `release ${baselineVersion} without tag`
  )

  commitScenarioManifest(context, {name, version: fixture.currentVersion, scripts: fixture.currentScripts}, "later development")
  git(context.work, ["push", "origin", "master"])
  writeFileSync(context.registryFile, JSON.stringify([`${name}@0.5.9`, `${name}@${baselineVersion}`]))

  return baselineHead
}

/**
 * Adds the historical published commit used by a no-tag bootstrap, followed by current master work.
 * @param {ScenarioContext} context The scenario context.
 * @param {{name?: string, baselineName?: string, baselineVersion?: string, manifestVersion?: string, currentVersion?: string}} [options] Fixture values.
 * @returns {string} The historical published commit SHA.
 */
function addBootstrapPublishedBaseline(context, options = {}) {
  const fixture = {
    name: "my-pkg",
    baselineName: "my-pkg",
    baselineVersion: "0.0.16",
    manifestVersion: options.baselineVersion ?? "0.0.16",
    currentVersion: "0.1.0",
    ...options
  }

  const baselineHead = commitScenarioManifest(
    context,
    {name: fixture.baselineName, version: fixture.manifestVersion, scripts: {}},
    `publish ${fixture.baselineVersion} without a tag`
  )

  commitScenarioManifest(context, {name: fixture.name, version: fixture.currentVersion, scripts: {}}, "later development")
  git(context.work, ["push", "origin", "master"])
  writeFileSync(context.registryFile, JSON.stringify([`${fixture.name}@${fixture.baselineVersion}`]))

  return baselineHead
}

/**
 * Runs the published-baseline bootstrap with authenticated fake registry provenance.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} gitHead The expected and registry Git commit.
 * @param {{version?: string, expectedGitHead?: string, registryVersion?: string, registryGitHead?: string, env?: Record<string, string>}} [options] Overrides.
 * @returns {{failure?: Error & {status?: number}, stdout: string, stderr: string, output: string}} CLI result.
 */
function runBootstrap(context, gitHead, options = {}) {
  const requested = {version: "0.0.16", ...options}
  const settings = {
    expectedGitHead: gitHead,
    registryVersion: requested.version,
    registryGitHead: gitHead,
    env: {},
    ...requested
  }

  return runCli(context, {
    args: ["--bootstrap-published", settings.version, "--expected-git-head", settings.expectedGitHead],
    env: {
      NPM_METADATA_VERSION: settings.registryVersion,
      NPM_METADATA_GIT_HEAD: settings.registryGitHead,
      ...settings.env
    }
  })
}

/**
 * Runs bootstrap expecting a pre-mutation failure.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} gitHead Expected historical Git commit.
 * @param {RegExp} pattern Expected failure diagnostic.
 * @param {{version?: string, expectedGitHead?: string, registryVersion?: string, registryGitHead?: string, env?: Record<string, string>}} [options] Overrides.
 * @returns {string} Combined CLI output.
 */
function assertBootstrapBlocked(context, gitHead, pattern, options = {}) {
  const result = runBootstrap(context, gitHead, options)

  assert.ok(result.failure)
  assert.match(result.output, pattern)
  assertNoReleaseMutations(commandsOf(context))

  return result.output
}

/**
 * Builds the standard no-tag published-history fixture used by bootstrap behavior tests.
 * @param {(context: ScenarioContext, baselineHead: string) => void} body Test body.
 * @param {{name?: string, baselineName?: string, baselineVersion?: string, manifestVersion?: string, currentVersion?: string}} [baselineOptions] Baseline overrides.
 */
function withBootstrapPublishedBaseline(body, baselineOptions = {}) {
  withRelease({name: "my-pkg", version: "0.0.1", scripts: {}, packageLock: true}, (context) => {
    body(context, addBootstrapPublishedBaseline(context, baselineOptions))
  })
}

const exactBootstrapRelease = {
  tag_name: "v0.0.16",
  name: "v0.0.16",
  draft: false,
  prerelease: false
}

/**
 * Asserts the immutable remote result shared by successful bootstrap and recovery paths.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} baselineHead Authenticated historical commit.
 */
function assertBootstrapRemoteState(context, baselineHead) {
  assert.equal(revParse(context.origin, "v0.0.16^{commit}"), baselineHead)
  assert.deepEqual(githubReleasesOf(context), [exactBootstrapRelease])
}

/**
 * Asserts that a retry reused existing immutable state instead of recreating or publishing it.
 * @param {ScenarioContext} context The scenario context.
 * @param {{includeRelease?: boolean}} [options] Whether GitHub release creation must also be absent.
 */
function assertBootstrapRetryDidNotRewrite(context, options = {}) {
  const commands = commandsOf(context)

  assert.equal(commands.some((command) => command.startsWith("git tag -a")), false)
  assert.equal(commands.includes("npm publish"), false)
  assert.equal(commands.some((command) => {
    return /(?:^|\s)(?:--force|-f|--force-with-lease)(?:\s|$)/u.test(command)
  }), false)
  if (options.includeRelease === true) {
    assert.equal(commands.some((command) => command.startsWith("gh release create")), false)
  }
}

/**
 * Asserts a CLI failure without assuming it happened before all mutations.
 * @param {{failure?: Error & {status?: number}, output: string}} result CLI result.
 * @param {RegExp} pattern Expected failure diagnostic.
 */
function assertCliFailure(result, pattern) {
  assert.ok(result.failure)
  assert.match(result.output, pattern)
}

/**
 * Retries an interrupted bootstrap and verifies reuse of its immutable state.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} baselineHead Authenticated historical commit.
 */
function resumeBootstrapAfterFailure(context, baselineHead) {
  clearCommands(context)
  const result = runBootstrap(context, baselineHead)

  assert.equal(result.failure, undefined, result.output)
  assertBootstrapRetryDidNotRewrite(context)
  assertBootstrapRemoteState(context, baselineHead)
}

test("documents the published-baseline bootstrap in CLI help without touching release state", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true}, (context) => {
    const result = runCli(context, {args: ["--help"]})

    assert.equal(result.failure, undefined, result.output)
    assert.match(result.stdout, /--bootstrap-published X\.Y\.Z --expected-git-head <40-character lowercase SHA>/u)
    assert.deepEqual(commandsOf(context), [])
  })
})

test("bootstrap requires an exact version and full lowercase Git SHA", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true}, (context) => {
    const invalidArgv = [
      ["--bootstrap-published"],
      ["--bootstrap-published", "next", "--expected-git-head", "a".repeat(40)],
      ["--bootstrap-published", "0.0.16", "--expected-git-head", "abc123"],
      ["--bootstrap-published", "0.0.16", "--expected-git-head", "A".repeat(40)]
    ]

    for (const args of invalidArgv) {
      assertBlocked(context, /bootstrap requires.*X\.Y\.Z.*40-character lowercase SHA/u, {args})
      clearCommands(context)
    }
  })
})

test("bootstraps the exact historical published commit with one annotated tag and GitHub release", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const currentHead = revParse(context.work, "HEAD")
    const result = runBootstrap(context, baselineHead)

    assert.equal(result.failure, undefined, result.output)
    assert.notEqual(baselineHead, currentHead, "the fixture must prove the tag does not target current HEAD")
    assert.equal(git(context.origin, ["cat-file", "-t", "v0.0.16"]).trim(), "tag")
    assert.equal(revParse(context.origin, "v0.0.16^{commit}"), baselineHead)
    assert.equal(revParse(context.origin, "master"), currentHead)
    assertBootstrapRemoteState(context, baselineHead)

    const commands = commandsOf(context)
    const tagObject = revParse(context.work, "refs/tags/v0.0.16")

    assert.ok(commands.includes("npm view my-pkg@0.0.16 version gitHead --json"))
    assert.ok(commands.includes(`git tag -a v0.0.16 ${baselineHead} -m v0.0.16`))
    assert.deepEqual(commands.filter((command) => command.startsWith("git push")), [
      `git push origin ${tagObject}:refs/tags/v0.0.16`
    ])
    assert.ok(commands.includes(
      "gh api --hostname github.com --method GET repos/fixture-owner/fixture-repository/releases/tags/v0.0.16"
    ))
    assert.ok(commands.includes(
      `gh release create v0.0.16 --repo github.com/fixture-owner/fixture-repository --verify-tag --title v0.0.16 ` +
      `--notes Bootstrap published npm baseline my-pkg@0.0.16 at ${baselineHead}.`
    ))
    assert.equal(commands.includes("npm publish"), false)
  })
})

test("bootstrap binds every GitHub operation to the validated origin repository", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {
      env: {
        GH_HOST: "wrong.example",
        GH_REPO: "ambient-owner/wrong-repository",
        GIT_ORIGIN_URL: "https://github.com/right-owner/right-repository.git"
      }
    })

    assert.equal(result.failure, undefined, result.output)
    const githubCommands = commandsOf(context).filter((command) => command.startsWith("gh "))
    assert.ok(githubCommands.length >= 3)
    assert.ok(githubCommands.filter((command) => command.startsWith("gh api ")).every((command) => {
      return command.includes("--hostname github.com") &&
        command.includes("repos/right-owner/right-repository/releases/tags/v0.0.16")
    }))
    assert.ok(githubCommands.some((command) => {
      return command.startsWith("gh release create v0.0.16 --repo github.com/right-owner/right-repository ")
    }))
    assert.equal(githubCommands.some((command) => command.includes("ambient-owner/wrong-repository")), false)
  })
})

test("bootstrap rejects an origin that is not an unambiguous GitHub repository", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {
      env: {GIT_ORIGIN_URL: "https://example.com/right-owner/right-repository.git"}
    })

    assertCliFailure(result, /origin.*unambiguous GitHub repository/u)
    assertNoReleaseMutations(commandsOf(context))
  })
})

test("bootstrap rejects multiple origin push URLs before release mutation", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {
      env: {
        GIT_ORIGIN_URLS: [
          "https://github.com/right-owner/right-repository.git",
          "https://github.com/other-owner/other-repository.git"
        ].join("\n")
      }
    })

    assertCliFailure(result, /origin must have exactly one non-empty push URL/u)
    assertNoReleaseMutations(commandsOf(context))
    assert.ok(commandsOf(context).includes("git remote get-url --push --all origin"))
  })
})

test("bootstrap verifies the tag on origin's validated push URL instead of its fetch URL", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const fetchOrigin = join(context.workspace, "fetch-origin.git")
    git(context.workspace, ["init", "--bare", "--initial-branch=master", fetchOrigin])
    git(context.work, ["push", fetchOrigin, "master"])
    git(context.work, ["remote", "set-url", "origin", fetchOrigin])
    git(context.work, ["remote", "set-url", "--add", "--push", "origin", context.origin])
    clearCommands(context)

    const result = runBootstrap(context, baselineHead)

    assert.equal(result.failure, undefined, result.output)
    assert.equal(git(fetchOrigin, ["tag", "-l", "v0.0.16"]).trim(), "")
    assertBootstrapRemoteState(context, baselineHead)
    assert.ok(commandsOf(context).includes(
      "git ls-remote --tags git@github.com:fixture-owner/fixture-repository.git " +
      "refs/tags/v0.0.16 refs/tags/v0.0.16^{}"
    ))
    assert.equal(commandsOf(context).some((command) => command.startsWith("git ls-remote --tags origin ")), false)
  })
})

test("bootstrap tag synchronization cannot advance origin/master after authoritative verification", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const verifiedMaster = revParse(context.work, "HEAD")
    const masterTree = revParse(context.work, "HEAD^{tree}")
    const competingMaster = git(context.work, [
      "commit-tree",
      masterTree,
      "-p",
      verifiedMaster,
      "-m",
      "concurrent remote master"
    ]).trim()
    git(context.work, ["push", "origin", `${competingMaster}:refs/heads/race-candidate`])
    clearCommands(context)

    const result = runBootstrap(context, baselineHead, {
      env: {GIT_ADVANCE_ORIGIN_MASTER_ON_TAG_FETCH: competingMaster}
    })

    assert.equal(result.failure, undefined, result.output)
    assert.equal(revParse(context.origin, "master"), verifiedMaster)
    assert.ok(commandsOf(context).includes("git fetch --no-tags origin refs/tags/*:refs/tags/*"))
    assert.equal(commandsOf(context).includes("git fetch origin --tags"), false)
  })
})

test("bootstrap fails closed for unpublished or incomplete registry provenance", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    writeFileSync(context.registryFile, "[]")

    assertBlocked(context, /could not authenticate registry metadata for my-pkg@0\.0\.16/u, {
      args: ["--bootstrap-published", "0.0.16", "--expected-git-head", baselineHead]
    })

    clearCommands(context)
    writeFileSync(context.registryFile, JSON.stringify(["my-pkg@0.0.16"]))
    assertBlocked(context, /registry metadata.*gitHead/u, {
      args: ["--bootstrap-published", "0.0.16", "--expected-git-head", baselineHead],
      env: {NPM_METADATA_VERSION: "0.0.16", NPM_METADATA_GIT_HEAD: ""}
    })
  })
})

test("bootstrap rejects registry version or operator Git SHA mismatches", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    assertBootstrapBlocked(context, baselineHead, /registry metadata.*version 0\.0\.16/u, {
      registryVersion: "0.0.15"
    })

    clearCommands(context)
    assertBootstrapBlocked(context, baselineHead, /does not exactly match.*expected baseline/u, {
      expectedGitHead: revParse(context.work, "HEAD")
    })
  })
})

test("bootstrap rejects a nonexistent full Git SHA", () => {
  withBootstrapPublishedBaseline((context) => {
    const missingHead = "f".repeat(40)

    assertBootstrapBlocked(context, missingHead, /gitHead f{40}.*missing from this repository/u)
  })
})

test("bootstrap rejects an annotated-tag object SHA even when it peels to a commit", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    git(context.work, ["tag", "-a", "published-object", baselineHead, "-m", "published-object"])
    const tagObject = revParse(context.work, "refs/tags/published-object")
    clearCommands(context)

    assertBootstrapBlocked(context, tagObject, /gitHead.*names a tag object, not a commit object/u)
  })
})

test("bootstrap rejects an unrelated commit outside verified master history", () => {
  withBootstrapPublishedBaseline((context) => {
    const tree = revParse(context.work, "HEAD^{tree}")
    const foreignHead = git(context.work, ["commit-tree", tree, "-m", "foreign history"]).trim()

    assertBootstrapBlocked(context, foreignHead, /not an ancestor of (?:verified )?(?:current master|origin\/master)/u)
  })
})

test("bootstrap rejects a historical manifest version mismatch", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    assertBootstrapBlocked(context, baselineHead, /declares version 0\.0\.15, not registry version 0\.0\.16/u)
  }, {manifestVersion: "0.0.15"})
})

test("bootstrap rejects a historical package-name mismatch", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    assertBootstrapBlocked(context, baselineHead, /declares name other-pkg, not the current package identity my-pkg/u)
  }, {baselineName: "other-pkg"})
})

test("bootstrap rejects dirty and non-master checkouts before release mutations", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    writeFileSync(join(context.work, "dirty.txt"), "dirty\n")
    let result = runBootstrap(context, baselineHead)

    assertCliFailure(result, /working tree has uncommitted changes/u)
    assertNoReleaseMutations(commandsOf(context))

    rmSync(join(context.work, "dirty.txt"))
    clearCommands(context)
    git(context.work, ["checkout", "-b", "feature"])
    result = runBootstrap(context, baselineHead)
    assertCliFailure(result, /bootstrap.*must be run from master/u)
    assertNoReleaseMutations(commandsOf(context))
  })
})

test("bootstrap rejects a diverged master checkout", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    git(context.work, ["commit", "--allow-empty", "-m", "local-only work"])

    const peer = join(context.workspace, "peer")
    git(context.workspace, ["clone", context.origin, peer])
    git(peer, ["config", "user.email", "release-patch-test@example.com"])
    git(peer, ["config", "user.name", "release-patch-test"])
    git(peer, ["commit", "--allow-empty", "-m", "remote-only work"])
    git(peer, ["push", "origin", "master"])

    assertBootstrapBlocked(context, baselineHead, /bootstrap.*master.*diverged|fast-forward/u)
  })
})

test("bootstrap rejects existing local or remote semver release tags", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    git(context.work, ["tag", "-a", "v0.0.1", "-m", "v0.0.1"])

    assertBootstrapBlocked(context, baselineHead, /bootstrap requires no existing.*semver release tags.*v0\.0\.1/u)

    git(context.work, ["tag", "-d", "v0.0.1"])
    git(context.work, ["tag", "-a", "v0.0.2", "-m", "v0.0.2"])
    git(context.work, ["push", "origin", "v0.0.2"])
    git(context.work, ["tag", "-d", "v0.0.2"])
    clearCommands(context)

    assertBootstrapBlocked(context, baselineHead, /bootstrap requires no existing.*semver release tags.*v0\.0\.2/u)
  })
})

test("bootstrap refuses to reinterpret an existing target tag on the wrong commit", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    git(context.work, ["tag", "-a", "v0.0.16", "-m", "v0.0.16"])

    assertBootstrapBlocked(context, baselineHead, /tag v0\.0\.16 already exists.*refusing to move, replace or force-push/u)
  })
})

test("ordinary reconciliation still rejects a repository with no annotated release baseline", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    assertReconciliationBlocked(context, /latest annotated release tag \(none\)/u, baselineHead)
  })
})

test("bootstrap safely resumes after a failed exact-tag push", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {env: {GIT_TAG_PUSH_FAIL: "1"}})

    assertCliFailure(result, /tag push.*rerun the exact bootstrap/u)
    assert.equal(git(context.work, ["cat-file", "-t", "v0.0.16"]).trim(), "tag")
    assert.equal(git(context.origin, ["tag", "-l", "v0.0.16"]).trim(), "")
    assert.deepEqual(githubReleasesOf(context), [])
    resumeBootstrapAfterFailure(context, baselineHead)
  })
})

test("bootstrap verifies the exact remote tag after a lost push response", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {env: {GIT_TAG_PUSH_FAIL_AFTER_PUSH: "1"}})

    assert.equal(result.failure, undefined, result.output)
    assert.equal(commandsOf(context).filter((command) => command.startsWith("git push origin")).length, 1)
    assertBootstrapRemoteState(context, baselineHead)
  })
})

test("bootstrap safely resumes GitHub release creation without rewriting its pushed tag", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {env: {GH_CREATE_FAIL: "1"}})

    assertCliFailure(result, /GitHub release creation.*rerun the exact bootstrap/u)
    assert.equal(revParse(context.origin, "v0.0.16^{commit}"), baselineHead)
    assert.deepEqual(githubReleasesOf(context), [])
    resumeBootstrapAfterFailure(context, baselineHead)
  })
})

test("bootstrap is idempotent after the exact tag and GitHub release exist", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    let result = runBootstrap(context, baselineHead)
    assert.equal(result.failure, undefined, result.output)

    clearCommands(context)
    result = runBootstrap(context, baselineHead)
    assert.equal(result.failure, undefined, result.output)
    assertBootstrapRetryDidNotRewrite(context, {includeRelease: true})
    assertBootstrapRemoteState(context, baselineHead)
  })
})

test("bootstrap verifies an exact release after GitHub loses the create response", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {env: {GH_CREATE_FAIL_AFTER_WRITE: "1"}})

    assert.equal(result.failure, undefined, result.output)
    assert.equal(commandsOf(context).filter((command) => command.startsWith("gh release create")).length, 1)
    assertBootstrapRemoteState(context, baselineHead)
  })
})

test("bootstrap fails closed on an ambiguous GitHub lookup without attempting a release overwrite", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    const result = runBootstrap(context, baselineHead, {env: {GH_API_FAIL: "1"}})

    assertCliFailure(result, /could not determine whether GitHub release v0\.0\.16 exists/u)
    assert.equal(commandsOf(context).some((command) => command.startsWith("gh release create")), false)
    assert.equal(revParse(context.origin, "v0.0.16^{commit}"), baselineHead)
  })
})

test("bootstrap never overwrites a mismatched existing GitHub release", () => {
  withBootstrapPublishedBaseline((context, baselineHead) => {
    let result = runBootstrap(context, baselineHead, {env: {GH_CREATE_FAIL: "1"}})
    assertCliFailure(result, /GitHub release creation/u)

    writeFileSync(context.githubReleasesFile, JSON.stringify([
      {tag_name: "v0.0.16", name: "wrong title", draft: false, prerelease: false}
    ]))
    clearCommands(context)
    result = runBootstrap(context, baselineHead)

    assertCliFailure(result, /GitHub release.*does not match/u)
    assert.equal(commandsOf(context).some((command) => command.startsWith("gh release create")), false)
    assert.deepEqual(githubReleasesOf(context), [
      {tag_name: "v0.0.16", name: "wrong title", draft: false, prerelease: false}
    ])
  })
})

/**
 * Runs the guarded reconciliation mode and asserts it fails without release mutations.
 * @param {ScenarioContext} context The scenario context.
 * @param {RegExp} pattern Expected diagnostic.
 * @param {string} gitHead Registry gitHead fixture.
 * @param {Record<string, string>} [env] Additional fake npm controls.
 */
function assertReconciliationBlocked(context, pattern, gitHead, env = {}) {
  assertBlocked(context, pattern, {
    args: ["--reconcile-published", "0.5.10", "--expected-git-head", gitHead],
    env: {NPM_METADATA_VERSION: "0.5.10", NPM_METADATA_GIT_HEAD: gitHead, ...env}
  })
}

test("reconciles an exact untagged published baseline and releases the following patch", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    const commands = release(context, {
      args: ["--reconcile-published", "0.5.10", "--expected-git-head", baselineHead],
      env: {NPM_METADATA_VERSION: "0.5.10", NPM_METADATA_GIT_HEAD: baselineHead}
    })

    assert.equal(git(context.origin, ["cat-file", "-t", "v0.5.10"]).trim(), "tag")
    assert.equal(revParse(context.origin, "v0.5.10^{commit}"), baselineHead)
    assert.ok(registryOf(context).includes("my-pkg@0.5.11"))
    assert.ok(commands.includes("npm view my-pkg@0.5.10 version gitHead --json"))
    assert.ok(commands.includes(`git tag -a v0.5.10 ${baselineHead} -m v0.5.10`))
    assert.ok(commands.includes("git push origin v0.5.10"))
    assert.ok(commands.indexOf("git push origin v0.5.10") < commands.indexOf("npm version 0.5.11 --no-git-tag-version"))
  })
})

test("reconciles consecutive published baselines one at a time before releasing the first unpublished patch", () => {
  withRelease({
    name: "docker-quack",
    version: "0.0.19",
    scripts: {},
    packageLock: true,
    annotatedTags: ["v0.0.19"],
    published: ["docker-quack@0.0.19"]
  }, (context) => {
    /** @type {Record<string, string>} */
    const publishedHeads = {}

    for (const version of ["0.0.20", "0.0.21", "0.0.22"]) {
      writeFileSync(join(context.work, "package.json"), JSON.stringify({name: "docker-quack", version, scripts: {}}, null, 2) + "\n")
      git(context.work, ["add", "package.json"])
      git(context.work, ["commit", "-m", `release ${version} without tag`])
      publishedHeads[version] = revParse(context.work, "HEAD")
    }

    git(context.work, ["push", "origin", "master"])
    writeFileSync(context.registryFile, JSON.stringify([
      "docker-quack@0.0.19",
      "docker-quack@0.0.20",
      "docker-quack@0.0.21",
      "docker-quack@0.0.22"
    ]))

    for (const version of ["0.0.20", "0.0.21"]) {
      const gitHead = publishedHeads[version]
      const commands = release(context, {
        args: ["--reconcile-published", version, "--expected-git-head", gitHead],
        env: {NPM_METADATA_VERSION: version, NPM_METADATA_GIT_HEAD: gitHead}
      })

      assert.equal(git(context.origin, ["cat-file", "-t", `v${version}`]).trim(), "tag")
      assert.equal(revParse(context.origin, `v${version}^{commit}`), gitHead)
      assert.deepEqual(commands.filter((command) => command.startsWith("git push")), [`git push origin v${version}`])
      assert.equal(ranCommand(commands, "npm install"), false, "a historical-gap step must not install")
      assert.equal(ranCommand(commands, "npm version "), false, "a historical-gap step must not bump")
      assert.equal(ranCommand(commands, "git commit"), false, "a historical-gap step must not commit")
      assert.equal(commands.includes("npm publish --dry-run"), false, "a historical-gap step must not dry-run")
      assert.equal(commands.includes("npm publish"), false, "a historical-gap step must not publish")
      clearCommands(context)
    }

    const finalVersion = "0.0.22"
    const finalHead = publishedHeads[finalVersion]
    const commands = release(context, {
      args: ["--reconcile-published", finalVersion, "--expected-git-head", finalHead],
      env: {NPM_METADATA_VERSION: finalVersion, NPM_METADATA_GIT_HEAD: finalHead}
    })

    assert.equal(revParse(context.origin, "v0.0.22^{commit}"), finalHead)
    assert.ok(commands.includes("git push origin v0.0.22"))
    assert.ok(commands.includes("npm version 0.0.23 --no-git-tag-version"))
    assert.ok(commands.includes("git push --atomic origin master v0.0.23"))
    assert.ok(registryOf(context).includes("docker-quack@0.0.23"))
  })
})

test("reconciliation rejects registry gitHead that differs from the operator's expected baseline SHA", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    const differentExpectedHead = revParse(context.work, "HEAD")

    assertBlocked(context, /registry gitHead .* does not exactly match.*expected baseline/u, {
      args: ["--reconcile-published", "0.5.10", "--expected-git-head", differentExpectedHead],
      env: {NPM_METADATA_VERSION: "0.5.10", NPM_METADATA_GIT_HEAD: baselineHead}
    })
  })
})

test("reconciliation rejects an unpublished preceding annotated tag", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    writeFileSync(context.registryFile, JSON.stringify(["my-pkg@0.5.10"]))
    assertReconciliationBlocked(context, /preceding release tag v0\.5\.9 is not published/u, baselineHead)
  })
})

test("reconciliation fails closed before tagging when registry provenance is incomplete", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    assertReconciliationBlocked(context, /registry metadata.*gitHead/u, baselineHead, {NPM_METADATA_GIT_HEAD: ""})
  })
})

test("reconciliation rejects a gitHead outside origin master history", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    addUntaggedPublishedBaseline(context)
    git(context.work, ["checkout", "--orphan", "foreign"])
    git(context.work, ["commit", "--allow-empty", "-m", "foreign history"])
    const foreignHead = revParse(context.work, "HEAD")
    git(context.work, ["checkout", "master"])

    assertReconciliationBlocked(context, /not an ancestor of origin\/master/u, foreignHead)
  })
})

test("reconciliation rejects a registry gitHead that does not exist locally after fetch", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    addUntaggedPublishedBaseline(context)
    assertReconciliationBlocked(context, /gitHead f{40}.*missing from this repository/u, "f".repeat(40))
  })
})

test("reconciliation rejects package identity or version mismatches at registry gitHead", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const wrongPackageHead = addUntaggedPublishedBaseline(context, {baselineName: "other-pkg"})
    assertReconciliationBlocked(context, /package\.json at .* declares name other-pkg/u, wrongPackageHead)
  })
})

test("reconciliation rejects a version mismatch at registry gitHead", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const wrongVersionHead = addUntaggedPublishedBaseline(context, {baselineVersion: "0.5.8"})
    assertReconciliationBlocked(context, /declares version 0\.5\.8, not registry version 0\.5\.10/u, wrongVersionHead)
  })
})

test("reconciliation refuses an existing tag instead of moving or replacing it", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    git(context.work, ["tag", "-a", "v0.5.10", "v0.5.9^{commit}", "-m", "wrong target"])
    git(context.work, ["push", "origin", "v0.5.10"])

    assertReconciliationBlocked(context, /tag v0\.5\.10 already exists/u, baselineHead)
    assert.equal(revParse(context.origin, "v0.5.10^{commit}"), revParse(context.origin, "v0.5.9^{commit}"))
  })
})

test("reconciliation fails closed before creating the baseline tag when the following-patch lookup is ambiguous", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)

    assertReconciliationBlocked(context, /could not determine whether my-pkg@0\.5\.11 is already published/u, baselineHead, {
      NPM_VIEW_ERROR_VERSION: "0.5.11",
      NPM_VIEW_ERROR_STDERR: "npm error code EAI_AGAIN\nnpm error network registry lookup failed",
      NPM_VIEW_ERROR_EXIT: "1"
    })
    assert.equal(git(context.work, ["tag", "-l", "v0.5.10"]).trim(), "")
  })
})

const reconciliationRetryFailures = /** @type {Array<[string, Record<string, string>]>} */ ([
  ["npm version", {NPM_VERSION_FAIL: "1"}],
  ["build", {BUILD_FAIL: "1"}],
  ["publish dry-run", {NPM_DRYRUN_FAIL: "1"}]
])

for (const [failureName, env] of reconciliationRetryFailures) {
  test(`reconciliation rolls back a failed ${failureName} so the exact invocation can be retried`, () => {
    withRelease({name: "my-pkg", version: "0.5.9", scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
      const baselineHead = addUntaggedPublishedBaseline(context, {currentScripts: {build: "tsc"}})
      const args = ["--reconcile-published", "0.5.10", "--expected-git-head", baselineHead]
      const metadataEnv = {NPM_METADATA_VERSION: "0.5.10", NPM_METADATA_GIT_HEAD: baselineHead}
      const first = runCli(context, {args, env: {...metadataEnv, ...env}})

      assert.ok(first.failure, `the ${failureName} fixture must fail`)
      assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "", "rollback must restore a clean tree")
      assert.equal(git(context.work, ["tag", "-l", "v0.5.11"]).trim(), "", "rollback must remove the local release tag")
      assert.equal(revParse(context.work, "HEAD"), revParse(context.origin, "master"), "rollback must restore synced master")

      clearCommands(context)
      release(context, {args, env: metadataEnv})
      assert.ok(registryOf(context).includes("my-pkg@0.5.11"), "the exact invocation must succeed on retry")
    })
  })
}

test("an ambiguous atomic push failure preserves exact state for package-owned resume recovery", () => {
  withRelease({name: "my-pkg", version: "0.5.9", scripts: {}, packageLock: true, annotatedTags: ["v0.5.9"]}, (context) => {
    const baselineHead = addUntaggedPublishedBaseline(context)
    const args = ["--reconcile-published", "0.5.10", "--expected-git-head", baselineHead]
    const metadataEnv = {NPM_METADATA_VERSION: "0.5.10", NPM_METADATA_GIT_HEAD: baselineHead}
    const first = runCli(context, {args, env: {...metadataEnv, GIT_ATOMIC_PUSH_FAIL: "1"}})

    assert.ok(first.failure, "the atomic push fixture must fail")
    assert.match(first.output, /atomic push.*--resume/u)
    assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "", "the release state must stay clean")
    assert.equal(revParse(context.work, "v0.5.11^{commit}"), revParse(context.work, "HEAD"), "the exact release tag must remain")

    clearCommands(context)
    release(context, {resume: true})
    assert.ok(registryOf(context).includes("my-pkg@0.5.11"), "resume must finish the exact release")
  })
})

test("fails as a duplicate and mutates nothing when the exact next version is already published", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0", "my-pkg@2.0.1"]}, (context) => {
    assertBlocked(context, /my-pkg@2\.0\.1 is already published/u)
  })
})

test("blocks all release mutations when the registry lookup fails for an unrelated reason", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    assertBlocked(context, /could not determine whether my-pkg@2\.0\.1 is already published/u, {
      env: {NPM_VIEW_ERROR_VERSION: "2.0.1", NPM_VIEW_ERROR_STDERR: "npm error code ENOTFOUND\nnpm error network request to registry failed", NPM_VIEW_ERROR_EXIT: "1"}
    })
  })
})

test("blocks when the lookup mixes an E404 with another error code", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v2.0.0"], published: ["my-pkg@2.0.0"]}, (context) => {
    assertBlocked(context, /could not determine whether my-pkg@2\.0\.1 is already published/u, {
      env: {NPM_VIEW_ERROR_VERSION: "2.0.1", NPM_VIEW_ERROR_STDERR: "npm error code E404\nnpm error code E401 Unauthorized", NPM_VIEW_ERROR_EXIT: "1"}
    })
  })
})

test("blocks a normal release when the latest annotated tag is not published on npm", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const output = assertBlocked(context, /latest release tag v1\.0\.0 is not published on npm/u)

    assert.match(output, /--resume/u)
  })
})

/**
 * Asserts a failed release recorded nothing: no commit, tag or push, an unmoved HEAD, no local
 * v1.0.1 tag left to poison the next derivation and no publish of the default fixture package.
 * @param {ScenarioContext} context The scenario context.
 * @param {string[]} commands The commands recorded during the run.
 * @param {string} headBefore The work-tree HEAD captured before the run.
 */
function assertFailedReleaseRecordedNothing(context, commands, headBefore) {
  assert.equal(ranCommand(commands, "git commit"), false, "no release commit may be recorded")
  assert.equal(ranCommand(commands, "git tag -a"), false, "no release tag may be created")
  assert.equal(ranCommand(commands, "git push"), false, "nothing may be pushed")
  assert.equal(git(context.work, ["tag", "-l", "v1.0.1"]).trim(), "", "no local v1.0.1 tag may be created")
  assert.equal(revParse(context.work, "HEAD"), headBefore, "HEAD must be unchanged")
  assert.equal(registryOf(context).includes("fixture-package@1.0.1"), false)
}

test("a failed publish dry-run leaves no release commit or tag behind", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const headBefore = revParse(context.work, "HEAD")
    const {failure} = runCli(context, {env: {NPM_DRYRUN_FAIL: "1"}})

    assert.ok(failure, "a failed dry-run must fail the release")

    assertFailedReleaseRecordedNothing(context, commandsOf(context), headBefore)
  })
})

test("refuses to tag or push when the working tree still has stray changes after committing", () => {
  withRelease({scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    // The build emits a non-ignored file that is not part of the intended version commit.
    const {failure, output} = runCli(context, {env: {BUILD_STRAY_FILE: "generated.txt"}})

    assert.ok(failure, "a stray working-tree change must fail the release")
    assert.match(output, /stray files/u)

    const commands = commandsOf(context)

    assert.equal(ranCommand(commands, "git tag -a"), false, "no tag may be created with stray changes present")
    assert.equal(ranCommand(commands, "git push"), false, "nothing may be pushed with stray changes present")
    assert.equal(git(context.work, ["tag", "-l", "v1.0.1"]).trim(), "")
    assert.equal(registryOf(context).includes("fixture-package@1.0.1"), false)
  })
})

test("a failed real publish pushes the tag, explains recovery, and resume finishes it exactly", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const {failure, output} = runCli(context, {env: {NPM_PUBLISH_FAIL: "1"}})

    assert.ok(failure, "a failed publish must surface a non-zero exit")
    assert.match(output, /tagged on origin but not on npm/u)
    assert.match(output, /--resume/u)
    assert.equal(output.includes("refused the credentials"), false, "an unclassified publish failure must not invent a credential diagnosis")

    // The commit and tag reached origin before publish failed, so recovery must not re-create them.
    assert.equal(git(context.origin, ["cat-file", "-t", "v1.0.1"]).trim(), "tag")
    assert.equal(registryOf(context).includes("my-pkg@1.0.1"), false)

    const headAfterFailure = revParse(context.work, "HEAD")
    const tagsAfterFailure = git(context.work, ["tag", "-l"]).trim()

    clearCommands(context)

    const resumeCommands = release(context, {resume: true})

    assert.ok(registryOf(context).includes("my-pkg@1.0.1"), "resume must publish the exact tagged version")
    assert.equal(ranCommand(resumeCommands, "npm version "), false, "resume must not bump")
    assert.equal(ranCommand(resumeCommands, "git commit"), false, "resume must not commit")
    assert.equal(ranCommand(resumeCommands, "git tag -a"), false, "resume must not create another tag")
    assert.equal(revParse(context.work, "HEAD"), headAfterFailure, "resume must not move HEAD")
    assert.equal(git(context.work, ["tag", "-l"]).trim(), tagsAfterFailure, "resume must not add tags")
  })
})

test("resume publishes the exact latest annotated tag when it matches HEAD and package.json", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const headBefore = revParse(context.work, "HEAD")
    const commands = release(context, {resume: true})

    assert.ok(registryOf(context).includes("my-pkg@1.0.0"), "resume must publish the exact tagged version")
    assert.ok(commands.includes("npm publish") && commands.includes("npm publish --dry-run"))
    assert.equal(ranCommand(commands, "npm version "), false)
    assert.equal(ranCommand(commands, "git tag -a"), false)
    assert.equal(revParse(context.work, "HEAD"), headBefore)
  })
})

test("bootstrap: resume publishes an initial tag and pushes it to origin", () => {
  withRelease({name: "my-pkg", version: "0.0.0", scripts: {}, packageLock: true, annotatedTags: ["v0.0.0"], published: [], pushTags: false}, (context) => {
    // The bootstrap tag exists locally only and is unpublished.
    assert.equal(git(context.origin, ["tag", "-l"]).trim(), "")

    release(context, {resume: true})

    assert.ok(registryOf(context).includes("my-pkg@0.0.0"), "resume must publish the initial tagged version")
    assert.equal(git(context.origin, ["cat-file", "-t", "v0.0.0"]).trim(), "tag", "resume must push the tag to origin")
    assert.equal(revParse(context.origin, "v0.0.0^{commit}"), revParse(context.origin, "master"))
  })
})

test("resume is a verified no-op when the tagged version is already published", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const commands = release(context, {resume: true})

    assert.deepEqual(registryOf(context), ["my-pkg@1.0.0"], "resume must not republish an already-published version")
    assert.equal(commands.includes("npm publish"), false, "an already-published version needs no publish")
    assert.ok(commands.includes("npm view my-pkg@1.0.0 version"), "resume must verify the published version")
  })
})

/**
 * Advances authoritative master after the release tag while keeping the manifest version unchanged.
 * The master-only build script proves resume reads and executes the tagged manifest instead.
 * @param {ScenarioContext} context The scenario context.
 * @returns {string} The advanced master commit SHA.
 */
function advanceMasterAfterReleaseTag(context) {
  writeFileSync(join(context.work, "package.json"), JSON.stringify({
    name: "my-pkg",
    version: "1.0.0",
    scripts: {build: "master-only-build"}
  }, null, 2) + "\n")
  git(context.work, ["add", "package.json"])
  git(context.work, ["commit", "-m", "advance master after release tag"])
  git(context.work, ["push", "origin", "master"])

  return revParse(context.work, "HEAD")
}

/**
 * Advances master after the release tag and leaves the caller on a branch at that exact commit.
 * @param {ScenarioContext} context The scenario context.
 * @returns {string} The advanced master and caller commit SHA.
 */
function prepareAdvancedResumeCaller(context) {
  const advancedMaster = advanceMasterAfterReleaseTag(context)
  git(context.work, ["checkout", "-b", "caller"])

  return advancedMaster
}

/**
 * Runs resume from a caller branch after master advances, with the requested failing gate mutation.
 * @param {ScenarioContext} context The scenario context.
 * @param {Record<string, string>} env Environment controls for the failure.
 * @returns {{advancedMaster: string, failure?: Error & {status?: number}, stdout: string, stderr: string, output: string}} The resume result and caller commit.
 */
function runAdvancedResumeFailure(context, env) {
  const advancedMaster = prepareAdvancedResumeCaller(context)

  return {advancedMaster, ...runCli(context, {resume: true, env})}
}

/**
 * Asserts resume returned to the caller's exact branch/commit with a clean sole worktree.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} callerHead Expected caller commit.
 */
function assertCallerCheckoutRestored(context, callerHead) {
  assert.equal(git(context.work, ["branch", "--show-current"]).trim(), "caller")
  assert.equal(revParse(context.work, "HEAD"), callerHead)
  assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "")
  assert.deepEqual(
    git(context.work, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")),
    [`worktree ${context.work}`]
  )
}

/**
 * Removes one temporary worktree intentionally leaked by the pre-fix process in RED signal tests.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} worktree Leaked worktree path.
 */
function removeInterruptedResumeWorktree(context, worktree) {
  git(context.work, ["worktree", "remove", "--force", worktree])
  const temporaryRoot = dirname(worktree)
  if (temporaryRoot.startsWith(join(tmpdir(), "release-patch-resume-"))) {
    rmSync(temporaryRoot, {force: true, recursive: true})
  }
}

/**
 * Restores the fixture caller branch when the pre-fix process left it on master.
 * @param {ScenarioContext} context The scenario context.
 */
function restoreInterruptedResumeCaller(context) {
  if (git(context.work, ["branch", "--show-current"]).trim() !== "caller") {
    git(context.work, ["checkout", "caller"])
  }
}

/**
 * Removes state intentionally leaked by the pre-fix process in RED signal tests.
 * @param {ScenarioContext} context The scenario context.
 */
function cleanupInterruptedResumeFixture(context) {
  const worktrees = git(context.work, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((worktree) => worktree !== context.work)

  for (const worktree of worktrees) removeInterruptedResumeWorktree(context, worktree)
  restoreInterruptedResumeCaller(context)
}

test("resume publishes the exact tagged tree after master advances and restores the caller checkout", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const taggedHead = revParse(context.work, "v1.0.0^{commit}")
    const tagObject = revParse(context.work, "refs/tags/v1.0.0")
    const advancedMaster = prepareAdvancedResumeCaller(context)

    const commands = release(context, {resume: true})

    assert.ok(registryOf(context).includes("my-pkg@1.0.0"), "resume must publish the tagged version")
    assert.equal(commands.includes("npm run build"), false, "resume must not run a script added only on later master")
    assert.ok(commands.some((command) => command.startsWith("git worktree add --detach ") && command.endsWith(` ${taggedHead}`)))
    assert.ok(commands.includes(
      `git push --atomic origin ${advancedMaster}:refs/heads/master ${tagObject}:refs/tags/v1.0.0`
    ))
    assert.equal(revParse(context.origin, "master"), advancedMaster, "resume must not rewind advanced master")
    assertCallerCheckoutRestored(context, advancedMaster)
  })
})

test("resume restores the caller checkout and removes the tagged worktree after a gate failure", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const {advancedMaster, failure, output} = runAdvancedResumeFailure(context, {NPM_DRYRUN_FAIL: "1"})

    assert.ok(failure, "the publish dry-run fixture must fail")
    assert.match(output, /publish dry-run failed/u)
    assert.ok(commandsOf(context).includes("npm publish --dry-run"), "the failure must occur inside the tagged worktree")
    assert.equal(commandsOf(context).includes("npm publish"), false)
    assert.equal(ranCommand(commandsOf(context), "git push"), false)
    assertCallerCheckoutRestored(context, advancedMaster)
  })
})

/** @type {{signal: TestTerminationSignal, stage: string, expectedOutput: RegExp | null, extraEnv: Record<string, string>}[]} */
const resumeSignalScenarios = [
  {signal: /** @type {TestTerminationSignal} */ ("SIGINT"), stage: "install", expectedOutput: null, extraEnv: {}},
  {signal: /** @type {TestTerminationSignal} */ ("SIGTERM"), stage: "verification", expectedOutput: null, extraEnv: {}},
  {signal: /** @type {TestTerminationSignal} */ ("SIGTERM"), stage: "dry-run", expectedOutput: /publish dry-run failed/u, extraEnv: {NPM_DRYRUN_FAIL: "1"}}
]

for (const scenario of resumeSignalScenarios) {
  test(`resume defers ${scenario.signal} during ${scenario.stage} until caller and worktree cleanup`, async () => {
    await withReleaseAsync({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, async (context) => {
      const advancedMaster = prepareAdvancedResumeCaller(context)
      const result = await signalResumeAt(context, scenario.signal, scenario.stage, scenario.extraEnv)

      try {
        assert.equal(result.code, null, result.output)
        assert.equal(result.signal, scenario.signal, result.output)
        if (scenario.expectedOutput !== null) assert.match(result.output, scenario.expectedOutput)
        assertCallerCheckoutRestored(context, advancedMaster)
      } finally {
        cleanupInterruptedResumeFixture(context)
      }
    })
  })
}

test("resume refuses a clean detached HEAD move after its gates and restores the caller checkout", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const advancedMaster = advanceMasterAfterReleaseTag(context)
    git(context.work, ["checkout", "-b", "caller"])
    const {failure, output} = runCli(context, {resume: true, env: {DRYRUN_MOVE_HEAD: advancedMaster}})

    assert.ok(failure, "a clean HEAD move away from the validated tag must block resume")
    assert.match(output, /worktree HEAD.*exact validated commit .* tagged v1\.0\.0/u)
    assert.equal(ranCommand(commandsOf(context), "git push"), false)
    assert.equal(commandsOf(context).includes("npm publish"), false)
    assert.equal(registryOf(context).includes("my-pkg@1.0.0"), false)
    assertCallerCheckoutRestored(context, advancedMaster)
  })
})

test("resume pushes the exact validated master and tag objects when local refs move concurrently", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: [], pushTags: false}, (context) => {
    const validatedMaster = revParse(context.work, "master")
    const validatedTagObject = revParse(context.work, "refs/tags/v1.0.0")

    git(context.work, ["checkout", "-b", "moving-target"])
    writeManifest(context.work, {name: "other-pkg", version: "9.9.9", scripts: {}})
    git(context.work, ["add", "package.json"])
    git(context.work, ["commit", "-m", "create a different local release target"])
    const movedMaster = revParse(context.work, "HEAD")
    git(context.work, ["tag", "-a", "alternate-object", "-m", "alternate-object"])
    const movedTagObject = revParse(context.work, "refs/tags/alternate-object")
    git(context.work, ["checkout", "master"])
    git(context.work, ["checkout", "-b", "caller"])

    const commands = release(context, {
      resume: true,
      env: {DRYRUN_MOVE_MASTER: movedMaster, DRYRUN_MOVE_RELEASE_TAG: movedTagObject}
    })

    assert.ok(registryOf(context).includes("my-pkg@1.0.0"), "resume must publish only the validated tagged package")
    assert.equal(revParse(context.work, "master"), movedMaster, "the fixture must move the local master ref")
    assert.equal(revParse(context.work, "refs/tags/v1.0.0"), movedTagObject, "the fixture must move the local tag ref")
    assert.equal(revParse(context.origin, "master"), validatedMaster, "the moved local master object must not be pushed")
    assert.equal(revParse(context.origin, "refs/tags/v1.0.0"), validatedTagObject, "the moved local tag object must not be pushed")
    assert.ok(commands.includes(
      `git push --atomic origin ${validatedMaster}:refs/heads/master ${validatedTagObject}:refs/tags/v1.0.0`
    ))
    assertCallerCheckoutRestored(context, validatedMaster)
  })
})

test("resume refuses a release tag that is not an ancestor of current master and restores the caller checkout", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: [], published: []}, (context) => {
    const masterHead = revParse(context.work, "master")
    git(context.work, ["checkout", "-b", "side-release"])
    git(context.work, ["commit", "--allow-empty", "-m", "release outside master"])
    git(context.work, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"])
    git(context.work, ["push", "origin", "v1.0.0"])
    git(context.work, ["checkout", "master"])
    git(context.work, ["checkout", "-b", "caller"])

    const {failure, output} = runCli(context, {resume: true})

    assert.ok(failure, "resume must refuse a release outside master history")
    assert.match(output, /v1\.0\.0.*not an ancestor of current master/u)
    assert.equal(registryOf(context).includes("my-pkg@1.0.0"), false)
    assert.equal(ranCommand(commandsOf(context), "git worktree add"), false)
    assertCallerCheckoutRestored(context, masterHead)
  })
})

test("resume refuses a tagged package-name mismatch and restores the caller checkout", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    writeFileSync(join(context.work, "package.json"), JSON.stringify({
      name: "other-pkg",
      version: "1.0.0",
      scripts: {}
    }, null, 2) + "\n")
    git(context.work, ["add", "package.json"])
    git(context.work, ["commit", "-m", "change package identity after release tag"])
    git(context.work, ["push", "origin", "master"])
    const advancedMaster = revParse(context.work, "HEAD")
    git(context.work, ["checkout", "-b", "caller"])

    const {failure, output} = runCli(context, {resume: true})

    assert.ok(failure, "resume must refuse a different tagged package identity")
    assert.match(output, /v1\.0\.0 declares name my-pkg, not current master package other-pkg/u)
    assert.equal(ranCommand(commandsOf(context), "git push"), false)
    assert.equal(commandsOf(context).includes("npm publish"), false)
    assertCallerCheckoutRestored(context, advancedMaster)
  })
})

test("resume refuses when package.json version does not match the tag", () => {
  withRelease({name: "my-pkg", version: "2.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    const {failure, output} = runCli(context, {resume: true})

    assert.ok(failure, "resume must refuse when package.json and the tag disagree")
    assert.match(output, /package\.json version \(2\.0\.0\) to exactly match the tag v1\.0\.0/u)
    assert.equal(registryOf(context).includes("my-pkg@1.0.0"), false)
  })
})

// --- Issue 1: resume must guarantee the pushed/published tree exactly matches the tagged commit. ---

/**
 * Asserts a resume run was blocked by the exact-tree integrity gate after install/build/dry-run,
 * pushing and publishing nothing.
 * @param {ScenarioContext} context The scenario context.
 * @param {{env: Record<string, string>, scripts?: Record<string, string>}} runOptions The run controls.
 */
function assertResumeTreeDrifted(context, runOptions) {
  const {failure, output} = runCli(context, {resume: true, env: runOptions.env})

  assert.ok(failure, "a tree that drifted from the tag must block resume")
  assert.match(output, /no longer matches the commit tagged v1\.0\.0/u)

  const commands = commandsOf(context)

  assert.equal(ranCommand(commands, "git push"), false, "nothing may be pushed once the tree drifted from the tag")
  assert.equal(commands.includes("npm publish"), false, "the real publish must not run once the tree drifted from the tag")
  assert.equal(registryOf(context).includes("my-pkg@1.0.0"), false, "nothing may be published once the tree drifted")
}

test("resume refuses to push or publish when install mutates a tracked file of the tagged tree", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    assertResumeTreeDrifted(context, {env: {INSTALL_TRACKED_FILE: ".gitignore"}})
  })
})

test("resume refuses to push or publish when the build emits a non-ignored file into the tagged tree", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    assertResumeTreeDrifted(context, {env: {BUILD_STRAY_FILE: "generated.txt"}})
  })
})

test("resume refuses to push or publish when the publish dry-run leaves a non-ignored file behind", () => {
  withRelease({name: "my-pkg", version: "1.0.0", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: []}, (context) => {
    assertResumeTreeDrifted(context, {env: {DRYRUN_STRAY_FILE: "generated.txt"}})
  })
})

// --- Issue 2: normal mode must never strand a pre-tag commit or commit anything but existing manifests. ---

/**
 * Asserts a stray non-ignored change from the given release step blocks before the commit, leaving
 * HEAD, the tags and the registry untouched.
 * @param {ScenarioContext} context The scenario context.
 * @param {Record<string, string>} env The env that steers the release step to emit a stray file.
 */
function assertStrayChangeBlocksBeforeCommit(context, env) {
  const headBefore = revParse(context.work, "HEAD")
  const {failure, output} = runCli(context, {env})

  assert.ok(failure, "a stray change must fail the release")
  assert.match(output, /stray files/u)

  assertFailedReleaseRecordedNothing(context, commandsOf(context), headBefore)
}

test("a stray build change blocks before committing and leaves HEAD and tags untouched", () => {
  withRelease({scripts: {build: "tsc"}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertStrayChangeBlocksBeforeCommit(context, {BUILD_STRAY_FILE: "generated.txt"})
  })
})

test("a stray dry-run change blocks before committing and leaves HEAD and tags untouched", () => {
  withRelease({scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertStrayChangeBlocksBeforeCommit(context, {DRYRUN_STRAY_FILE: "generated.txt"})
  })
})

test("a newly generated lockfile is rejected and never committed into the release", () => {
  withRelease({scripts: {}, annotatedTags: ["v1.0.0"]}, (context) => {
    const headBefore = revParse(context.work, "HEAD")
    const {failure, output} = runCli(context, {env: {INSTALL_LOCKFILE: "1"}})

    assert.ok(failure, "a newly generated lockfile must fail the release")
    assert.match(output, /package-lock\.json/u)

    const commands = commandsOf(context)

    assert.equal(ranCommand(commands, "git add package-lock.json"), false, "a newly generated lockfile must never be staged")
    assertFailedReleaseRecordedNothing(context, commands, headBefore)
  })
})

test("a tag-creation failure rolls the release commit back and a retry then releases the intended version", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const headBefore = revParse(context.work, "HEAD")

    // Force annotated tag creation to fail deterministically: require tag signing but point gpg at a
    // program that always fails, so `git tag -a` errors while the unsigned commit still succeeds.
    git(context.work, ["config", "tag.gpgsign", "true"])
    git(context.work, ["config", "gpg.program", "/bin/false"])

    const {failure, output} = runCli(context)

    assert.ok(failure, "a failed tag creation must fail the release")
    assert.match(output, /rolled back/u)
    assert.match(output, new RegExp(headBefore.slice(0, 12)), "the recovery message must report the restored HEAD")

    const commands = commandsOf(context)

    assert.ok(ranCommand(commands, "git commit"), "the release commit is created before the tag can fail")
    assert.ok(ranCommand(commands, `git reset --hard ${headBefore}`), "the stranded release commit must be rolled back")
    assert.equal(ranCommand(commands, "git push"), false, "nothing may be pushed after a tag failure")
    assert.equal(revParse(context.work, "HEAD"), headBefore, "HEAD must be restored to the pre-release commit")
    assert.equal(git(context.work, ["tag", "-l", "v1.0.1"]).trim(), "", "no new tag may remain after the rollback")
    assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "", "the tree must be clean after the rollback")
    assert.equal(registryOf(context).includes("my-pkg@1.0.1"), false)

    // Restore signing config and retry: the intended version now releases end to end.
    git(context.work, ["config", "tag.gpgsign", "false"])
    git(context.work, ["config", "--unset", "gpg.program"])
    clearCommands(context)

    release(context)

    assert.ok(registryOf(context).includes("my-pkg@1.0.1"), "the retry must publish the intended version")
    assert.equal(git(context.origin, ["cat-file", "-t", "v1.0.1"]).trim(), "tag", "the retry must push the annotated tag")
    assert.equal(revParse(context.origin, "v1.0.1^{commit}"), revParse(context.origin, "master"))
  })
})

test("does not let a malicious package name reach the shell or the registry", () => {
  const markerDirectory = mkdtempSync(join(tmpdir(), "release-patch-marker-"))
  const marker = join(markerDirectory, "pwned")

  try {
    withRelease({name: `evil-$(touch ${marker})`, scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
      // npm's name grammar rejects the hostile name outright, before any command could execute it.
      assertBlocked(context, /is not a valid npm package name/u)
      assert.equal(existsSync(marker), false, "a malicious package name must never execute injected shell commands")
    })
  } finally {
    rmSync(markerDirectory, {force: true, recursive: true})
  }
})

// --- Protected default branch: the bump is prepared on a release branch and finished after the pull request merges. ---

/**
 * Reads an exact ref object from the bare origin fixture.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} ref Ref name to read.
 * @returns {string | null} The object SHA, or null when origin does not carry the ref.
 */
function originRef(context, ref) {
  try {
    return git(context.origin, ["rev-parse", "--verify", ref]).trim()
  } catch {
    return null
  }
}

/**
 * Asserts the recorded push targets the prepared release branch and its exact tag, never the default
 * branch, and that no publication ran before the pull request merged.
 * @param {string[]} commands The command lines invoked by the CLI.
 * @param {string} branch Expected release branch ref.
 * @param {string} releaseTag Expected release tag ref.
 */
function assertPushTargetsReleaseBranch(commands, branch, releaseTag) {
  const pushes = commands.filter((line) => line.startsWith("git push"))

  assert.equal(pushes.length, 1, "the prepared bump must be pushed atomically in a single push")
  assert.equal(pushes[0].includes("refs/heads/master"), false, "the protected default branch must never be a push target")
  assert.ok(pushes[0].includes(`:refs/heads/${branch}`), `the push must target the release branch: ${pushes[0]}`)
  assert.ok(pushes[0].includes(`:refs/tags/${releaseTag}`), `the push must target the exact tag: ${pushes[0]}`)
  assert.equal(commands.includes("npm publish"), false, "the prepared candidate must never be published before its merge")
}

/**
 * Asserts the isolated registry fixture still holds exactly the seeded specs.
 * @param {ScenarioContext} context The scenario context.
 * @param {string[]} expected The specs expected to remain published.
 */
function assertRegistryUnchanged(context, expected) {
  assert.deepEqual(registryOf(context), expected)
}

/**
 * Prepares a protected-default-branch bump and returns the commit origin's release branch carries. Every
 * protected-flow scenario starts from this state, and the shared assertions are the flow's guarantees: one
 * atomic push that targets the release branch and its tag, never the default branch, and no publication.
 * @param {ScenarioContext} context The scenario context.
 * @returns {string} The prepared release commit on origin.
 */
function prepareProtectedBump(context) {
  const commands = release(context, {args: ["--bump-branch"], env: {GIT_PROTECTED_MASTER: "1"}})

  assertPushTargetsReleaseBranch(commands, "release/v1.0.1", "v1.0.1")

  const preparedCommit = originRef(context, "refs/heads/release/v1.0.1")

  assert.ok(preparedCommit, "origin must carry the prepared release branch")

  return preparedCommit
}

test("reproduces the protected-branch refusal for a normal release without moving origin or npm", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const baselineCommit = revParse(context.origin, "master")

    const {failure, output} = runCli(context, {env: {GIT_PROTECTED_MASTER: "1"}})

    assert.ok(failure, "a protected default branch must refuse the normal release push")
    assert.match(output, /Not allowed to push to protected branch master/u)

    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must not move")
    assert.equal(originRef(context, "refs/tags/v1.0.1"), null, "the release tag must not reach origin on a refused push")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
  })
})

test("the protected flow prepares the bump on a release branch without pushing the default branch or publishing", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const baselineCommit = revParse(context.origin, "master")
    const preparedCommit = prepareProtectedBump(context)

    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must stay where it was")
    assert.equal(git(context.origin, ["cat-file", "-t", "v1.0.1"]).trim(), "tag", "the prepared tag must be an annotated tag object")
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the annotated tag must peel to the prepared commit")
    assert.equal(revParse(context.work, "master"), baselineCommit, "local master must return to the pre-release commit")
    assert.equal(git(context.work, ["status", "--porcelain"]).trim(), "", "the tree must stay clean after the prepared bump")
  })
})

test("the protected flow publishes the exact merged source only after the bump pull request merges", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const preparedCommit = prepareProtectedBump(context)

    // The provider merge is the only thing that advances the protected default branch.
    git(context.origin, ["update-ref", "refs/heads/master", preparedCommit])
    clearCommands(context)

    const commands = release(context, {args: ["--resume"], env: {GIT_PROTECTED_MASTER: "1"}})

    assert.ok(commands.includes("npm publish"), "the finish step publishes the merged candidate")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0", "my-pkg@1.0.1"])

    const publishedSource = JSON.parse(git(context.work, ["show", "v1.0.1:package.json"]))

    assert.equal(publishedSource.name, "my-pkg")
    assert.equal(publishedSource.version, "1.0.1", "the published artifact must come from the exact tagged source")
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the tag must still name the prepared commit")
    assert.equal(originRef(context, "refs/heads/master"), preparedCommit, "the merged source must be the published source")
  })
})

test("retrying the protected preparation is idempotent and mutates nothing", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    const preparedCommit = prepareProtectedBump(context)

    clearCommands(context)
    const output = runCli(context, {args: ["--bump-branch"], env: {GIT_PROTECTED_MASTER: "1"}})

    assert.equal(output.failure, undefined, `the retry must be a verified no-op:\n${output.output}`)
    assert.match(output.output, /already prepared on origin branch release\/v1\.0\.1/u)
    assertNoReleaseMutations(commandsOf(context))

    assert.equal(originRef(context, "refs/heads/release/v1.0.1"), preparedCommit, "the retry must not move the prepared branch")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
  })
})

test("the protected flow fails closed when origin's release branch carries a different source than the tag", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    prepareProtectedBump(context)

    git(context.work, ["commit", "--allow-empty", "-m", "unrelated work"])
    const unrelated = revParse(context.work, "HEAD")

    // Put the object on origin through a branch, then move the prepared branch ref onto it so origin's
    // branch and the annotated tag disagree about which source this release belongs to.
    git(context.work, ["push", "origin", `${unrelated}:refs/heads/unrelated`])
    git(context.origin, ["update-ref", "refs/heads/release/v1.0.1", unrelated])
    clearCommands(context)

    const {failure, output} = runCli(context, {args: ["--bump-branch"], env: {GIT_PROTECTED_MASTER: "1"}})

    assert.ok(failure, "a branch that disagrees with the tag must fail closed")
    assert.match(output, /does not carry annotated v1\.0\.1 on branch release\/v1\.0\.1/u)
    assertNoReleaseMutations(commandsOf(context))
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
  })
})

test("the protected flow fails closed when the candidate version is already published", () => {
  withRelease({
    name: "my-pkg",
    scripts: {},
    packageLock: true,
    annotatedTags: ["v1.0.0"],
    published: ["my-pkg@1.0.0", "my-pkg@1.0.1"]
  }, (context) => {
    assertBlocked(context, /my-pkg@1\.0\.1 is already published/u, {args: ["--bump-branch"], env: {GIT_PROTECTED_MASTER: "1"}})
    assertRegistryUnchanged(context, ["my-pkg@1.0.0", "my-pkg@1.0.1"])
  })
})

test("the protected flow refuses to publish a candidate whose pull request has not merged", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"]}, (context) => {
    prepareProtectedBump(context)
    clearCommands(context)

    const {failure, output} = runCli(context, {args: ["--resume"], env: {GIT_PROTECTED_MASTER: "1"}})

    assert.ok(failure, "an unmerged candidate must not be published")
    assert.match(output, /is not an ancestor of current master/u)
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
  })
})

test("documents the protected-default-branch bump in CLI help without touching release state", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    const result = runCli(context, {args: ["--help"]})

    assert.equal(result.failure, undefined, `expected help to succeed:\n${result.output}`)
    assert.match(result.output, /release-patch --bump-branch \[--branch <name>\]/u)
    assertNoReleaseMutations(commandsOf(context))
  })
})

test("rejects a branch name Git cannot store before any release mutation", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"]}, (context) => {
    assertBlocked(context, /--bump-branch takes no argument, or/u, {args: ["--bump-branch", "--branch", "release/../v1.0.1"]})
  })
})

// ---------------------------------------------------------------------------
// The pull-request owner flow (`--finish-through-pr`). The provider here is a scripted fixture, so a test
// can hold `mergeable: true` while the required matrix is still pending and then complete the generation,
// without ever reaching a live instance. What the tests assert is the shipped behaviour: a verdict at the
// exact live head, and a merge readback that still names that same source before anything is published.
// ---------------------------------------------------------------------------

const gateIdentity = {host: "forgejo.test", owner: "diestoeckels", repo: "velocious-fixture"}
const gateRequiredContexts = ["TensorBuzz: Lint", "TensorBuzz: Tests"]
const gateHead = "1111111111111111111111111111111111111111"
const movedHead = "2222222222222222222222222222222222222222"

// Generation identity as the provider reports it: every lane of one build generation links to the same
// generation page and differs only in its query parameters.
const gateGenerationCurrent = "https://tensorbuzz.test/projects/fixture/build-groups/generation-current"
const gateGenerationOlder = "https://tensorbuzz.test/projects/fixture/build-groups/generation-older"

// The gate file is declared in the scenario's ignore list so the clean-tree preflight sees the same state
// a committed gate file produces in a real checkout.
const gateGitignore = "node_modules\nrelease-gate.json\n"

/**
 * @param {string} context Context name.
 * @param {string} status Row status.
 * @param {string} [time] Row timestamp.
 * @param {string} [description] Row description.
 * @param {string} [targetUrl] Row target link, which carries the generation that posted it.
 * @returns {{context: string, status: string, description: string, created_at: string, target_url: string}} Provider-shaped status row.
 */
function providerRow(context, status, time = "2026-12-06T10:00:00Z", description = "", targetUrl = "") {
  return {context, status, description, created_at: time, target_url: targetUrl}
}

/**
 * @param {string} headSha Commit the provider reports the generation for.
 * @param {Array<Record<string, string>>} rows Provider-shaped rows.
 * @returns {{sha: string, statuses: Array<Record<string, string>>}} Combined status payload.
 */
function providerGeneration(headSha, rows) {
  return {sha: headSha, statuses: rows}
}

/**
 * @param {number} number Pull request number.
 * @param {string} headSha Live head.
 * @param {{merged?: boolean, mergeable?: boolean, mergeCommitSha?: string | null, headRef?: string | null}} [state] Provider state.
 * @returns {Record<string, unknown>} Pull payload in the provider's field shape.
 */
function providerPull(number, headSha, state = {}) {
  return {
    number,
    state: state.merged ? "closed" : "open",
    merged: state.merged === true,
    mergeable: state.mergeable !== false,
    head: {sha: headSha, ref: state.headRef ?? null},
    merge_commit_sha: state.mergeCommitSha ?? null
  }
}

/**
 * A scripted provider that serves its entries in order, so the same route can answer pending on the first
 * read and success on the next. Every call is recorded, which is how these tests prove that a refused gate
 * never reaches the merge endpoint.
 * @param {Array<{method: string, path: string, payload: unknown, status?: number}>} scripted Routes to serve in order.
 * @returns {{fetchImpl: (url: string, init: {method: string, headers: Record<string, string>, body?: string}) => Promise<{status: number, payload: unknown}>, calls: string[]}} Scripted provider.
 */
function scriptedProvider(scripted) {
  /** @type {string[]} */
  const calls = []
  const served = new Set()

  return {
    calls,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname
      calls.push(`${init.method} ${path}${init.body === undefined ? "" : ` ${init.body}`}`)

      const index = scripted.findIndex((entry, position) => entry.method === init.method && path.endsWith(entry.path) && !served.has(position))

      if (index < 0) return {status: 404, payload: {message: "not_found"}}

      served.add(index)

      return {status: scripted[index].status ?? 200, payload: scripted[index].payload}
    }
  }
}

/**
 * @param {Record<string, unknown>} [overrides] Declared gate fields to change.
 * @returns {ReturnType<typeof parseGateConfig>} Validated gate configuration.
 */
function gateConfig(overrides = {}) {
  return parseGateConfig({
    provider: "forgejo",
    host: gateIdentity.host,
    owner: gateIdentity.owner,
    repo: gateIdentity.repo,
    requiredContexts: gateRequiredContexts,
    ...overrides
  })
}

/**
 * Asserts a scripted generation refuses the gate and that the refusal never reached the merge endpoint.
 * @param {string[]} calls Recorded provider calls.
 * @param {ReturnType<typeof evaluateRequiredChecks>} verdict Gate verdict.
 * @param {RegExp} pattern Reason the verdict must report.
 */
function assertGateRefusesWithoutMerge(calls, verdict, pattern) {
  assert.equal(verdict.passed, false, "the gate must refuse")
  assert.match(verdict.reasons.join("; "), pattern)
  assert.equal(calls.some((call) => call.startsWith("POST")), false, "a refused gate must not attempt a merge")
}

/**
 * Reads a scripted generation through the provider client and judges it.
 * @param {Array<{method: string, path: string, payload: unknown}>} scripted Routes to serve in order.
 * @param {Record<string, unknown>} [overrides] Declared gate fields to change.
 * @returns {Promise<{calls: string[], verdict: ReturnType<typeof evaluateRequiredChecks>}>} Calls and verdict.
 */
async function gateVerdictFromScriptedProvider(scripted, overrides = {}) {
  const provider = scriptedProvider(scripted)
  const config = gateConfig(overrides)
  const client = createProviderClient(config, provider.fetchImpl, "fixture-token")
  const headSha = gateHeadOf(await client.readPullRequest(7))
  const generation = await client.readStatuses(headSha)

  return {calls: provider.calls, verdict: evaluateRequiredChecks(generation.reportedSha, generation.rows, config.requiredContexts)}
}

/**
 * @param {{headSha: string | null}} pull Pull state.
 * @returns {string} The head the fixture must report for a flow to be runnable.
 */
function gateHeadOf(pull) {
  const headSha = pull.headSha

  assert.ok(headSha !== null, "the scripted pull request must report a head commit")

  return headSha
}

/**
 * Writes the consumer's declared required matrix into the scenario package root.
 * @param {ScenarioContext} context The scenario context.
 * @param {Record<string, unknown>} [overrides] Declared gate fields to change.
 */
function writeGateConfig(context, overrides = {}) {
  writeFileSync(join(context.work, "release-gate.json"), JSON.stringify({
    provider: "forgejo",
    host: gateIdentity.host,
    owner: gateIdentity.owner,
    repo: gateIdentity.repo,
    requiredContexts: gateRequiredContexts,
    ...overrides
  }, null, 2) + "\n")
}

/**
 * The module the shipped command is started with, so `--finish-through-pr` reads its pull request, its
 * generation and its merge from a scripted fixture exactly as it would from a live instance. A fixture
 * entry may carry a `sideEffect`: real git runs against origin when that entry is served, which is how a
 * test moves provider state inside the transaction the flow is already inside.
 * @returns {string} Module contents.
 */
function fakeProviderFetchModule() {
  return `#!/usr/bin/env node
import {appendFileSync, readFileSync} from "node:fs"
import {execFileSync} from "node:child_process"

const scripted = JSON.parse(readFileSync(process.env.PROVIDER_FIXTURE_FILE, "utf8"))
const served = new Set()

globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname
  appendFileSync(process.env.COMMAND_LOG, init.method + " " + path + (init.body === undefined ? "" : " " + init.body) + "\\n")

  const index = scripted.findIndex((entry, position) => entry.method === init.method && path.endsWith(entry.path) && !served.has(position))

  if (index < 0) return {status: 404, text: async () => JSON.stringify({message: "not_found"})}

  served.add(index)

  const entry = scripted[index]

  if (entry.sideEffect !== undefined) {
    execFileSync(process.env.REAL_GIT, ["--git-dir", process.env.GIT_ORIGIN_PATH, ...entry.sideEffect], {stdio: "inherit"})
  }

  return {status: entry.status ?? 200, text: async () => JSON.stringify(entry.payload)}
}
`
}

/**
 * Runs the shipped command against the scripted provider.
 * @param {ScenarioContext} context The scenario context.
 * @param {Array<{method: string, path: string, payload: unknown, status?: number, sideEffect?: string[]}>} scripted Routes to serve in order.
 * @param {number} prNumber Pull request number.
 * @param {Record<string, string>} [extraEnv] Additional fixture controls.
 * @param {string[]} [modeArgs] Mode flag to run with the pull request number.
 * @returns {{failure?: Error & {status?: number}, stdout: string, stderr: string, output: string}} The run result.
 */
function runGateCli(context, scripted, prNumber, extraEnv = {}, modeArgs = ["--finish-through-pr"]) {
  const fixtureFile = join(context.workspace, "provider-fixture.json")
  const moduleFile = join(context.workspace, "fake-provider-fetch.mjs")

  writeFileSync(fixtureFile, JSON.stringify(scripted))
  writeExecutable(moduleFile, fakeProviderFetchModule())

  const env = cliEnvironment(context, {
    GIT_ORIGIN_URL: `git@${gateIdentity.host}:${gateIdentity.owner}/${gateIdentity.repo}.git`,
    PROVIDER_FIXTURE_FILE: fixtureFile,
    RELEASE_PATCH_GATE_TOKEN: "fixture-token",
    ...extraEnv
  })

  try {
    const stdout = execFileSync(process.execPath, ["--import", pathToFileURL(moduleFile).href, releasePatchBin, ...modeArgs, String(prNumber)], {cwd: context.work, env, encoding: "utf8", stdio: "pipe"})

    return {failure: undefined, stdout, stderr: "", output: stdout}
  } catch (error) {
    return failureResult(error)
  }
}

/**
 * Simulates what the provider does when a pull request merges: the default branch advances to a merge
 * commit whose second parent is the prepared candidate. The commit is built with real git so the flow's
 * merge readback is judged against genuine ancestry rather than an assumption.
 * @param {ScenarioContext} context The scenario context.
 * @param {string} preparedCommit The candidate commit on the release branch.
 * @returns {string} The merge commit origin's master now carries.
 */
function simulateProviderMerge(context, preparedCommit) {
  git(context.work, ["checkout", "-B", "provider-merge-simulation", "master"])
  git(context.work, ["merge", "--no-ff", "-m", "Merge pull request from release/v1.0.1", preparedCommit])

  const mergeCommit = revParse(context.work, "HEAD")

  git(context.work, ["push", "origin", `${mergeCommit}:refs/heads/master`])
  git(context.work, ["checkout", "master"])

  return mergeCommit
}

/**
 * Asserts the shipped command refused without merging or publishing anything.
 * @param {ScenarioContext} context The scenario context.
 * @param {number} prNumber Pull request number the fixture serves.
 */
function assertNoGateMutation(context, prNumber) {
  const commands = commandsOf(context)

  assert.equal(commands.some((line) => line.includes(`/pulls/${prNumber}/merge`)), false, `no merge may be attempted for pull request ${prNumber}`)
  assert.equal(ranCommand(commands, "npm publish"), false, "a refused gate must not publish")
  assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
}

test("the gate refuses the measured shape where the provider reports mergeable while required CI is pending", async () => {
  const provider = scriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "pending"),
      providerRow("TensorBuzz: Tests", "success")
    ])}
  ])

  const client = createProviderClient(gateConfig(), provider.fetchImpl, "fixture-token")
  const pull = await client.readPullRequest(7)

  assert.equal(pull.mergeable, true, "the fixture must reproduce the provider reporting the pull request mergeable")

  const generation = await client.readStatuses(gateHeadOf(pull))

  assert.equal(generation.reportedSha, gateHead, "the fixture must report the generation for the exact head")
  assertGateRefusesWithoutMerge(provider.calls, evaluateRequiredChecks(generation.reportedSha, generation.rows, gateRequiredContexts), /context "TensorBuzz: Lint" reports pending/u)
})

test("the gate refuses when a declared required context is missing from the generation", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [providerRow("TensorBuzz: Lint", "success")])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /required context "TensorBuzz: Tests" is missing/u)
})

test("the gate refuses a required context that reports a failure", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "success"),
      providerRow("TensorBuzz: Tests", "failure", "2026-12-06T10:05:00Z", "1 test failed")
    ])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /context "TensorBuzz: Tests" reports failure/u)
})

test("the gate refuses a superseded row even when the provider stores it as a terminal status", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "success"),
      providerRow("TensorBuzz: Tests", "error", "2026-12-06T10:05:00Z", "Cancelled on TensorBuzz (superseded_by_newer_build_group)")
    ])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /TensorBuzz: Tests" is superseded/u)
})

test("the gate judges the newest row per context, not the whole reported history", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "pending", "2026-12-06T10:00:00Z"),
      providerRow("TensorBuzz: Lint", "success", "2026-12-06T10:12:00Z"),
      providerRow("TensorBuzz: Tests", "success")
    ])}
  ])

  assert.equal(verdict.verdict.passed, true, `the completed generation must pass:\n${verdict.verdict.reasons.join("; ")}`)
})

test("the gate refuses a partial replacement generation instead of inheriting an older generation's rows", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "success", "2026-12-06T10:00:00Z", "Passed on TensorBuzz (120s)", `${gateGenerationOlder}?build=lint`),
      providerRow("TensorBuzz: Tests", "success", "2026-12-06T11:00:00Z", "Passed on TensorBuzz (90s)", `${gateGenerationCurrent}?build=tests`)
    ])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /reports generation .+generation-older, not the current generation .+generation-current/u)
})

test("the gate passes a completed current generation that covers the declared matrix", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "pending", "2026-12-06T10:00:00Z", "Running on TensorBuzz", `${gateGenerationOlder}?build=lint`),
      providerRow("TensorBuzz: Lint", "success", "2026-12-06T11:00:00Z", "Passed on TensorBuzz (120s)", `${gateGenerationCurrent}?build=lint-rerun`),
      providerRow("TensorBuzz: Tests", "success", "2026-12-06T11:05:00Z", "Passed on TensorBuzz (90s)", `${gateGenerationCurrent}?build=tests`)
    ])}
  ])

  assert.equal(verdict.verdict.passed, true, `the completed current generation must pass:\n${verdict.verdict.reasons.join("; ")}`)
})

test("the gate refuses when nothing was reported for the exact head", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /no check rows were reported/u)
})

test("the gate refuses a context outside the declared matrix so a grown matrix cannot pass on a partial tally", async () => {
  const verdict = await gateVerdictFromScriptedProvider([
    {method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})},
    {method: "GET", path: `/commits/${gateHead}/status`, payload: providerGeneration(gateHead, [
      providerRow("TensorBuzz: Lint", "success"),
      providerRow("TensorBuzz: Tests", "success"),
      providerRow("TensorBuzz: Browser Tests", "pending")
    ])}
  ])

  assertGateRefusesWithoutMerge(verdict.calls, verdict.verdict, /context "TensorBuzz: Browser Tests" reports pending/u)
})

test("the gate refuses an empty declared matrix instead of guessing which checks the repository requires", () => {
  assert.throws(() => gateConfig({requiredContexts: []}), /must declare a non-empty requiredContexts list/u)
})

test("the provider client merges through each provider's documented verb and body, pinned to the gated head", async () => {
  const provider = scriptedProvider([
    {method: "POST", path: "/pulls/7/merge", payload: {message: ""}},
    {method: "PUT", path: "/pulls/7/merge", payload: {message: ""}}
  ])

  await createProviderClient(gateConfig(), provider.fetchImpl, "fixture-token").mergePullRequest(7, gateHead)
  await createProviderClient(gateConfig({provider: "github"}), provider.fetchImpl, "fixture-token").mergePullRequest(7, gateHead)

  assert.deepEqual(provider.calls, [
    `POST /api/v1/repos/${gateIdentity.owner}/${gateIdentity.repo}/pulls/7/merge {"Do":"merge","head_commit_id":"${gateHead}"}`,
    `PUT /repos/${gateIdentity.owner}/${gateIdentity.repo}/pulls/7/merge {"merge_method":"merge","sha":"${gateHead}"}`
  ])
})

test("the provider client refuses instead of falling back when a provider does not accept the other provider's verb", async () => {
  const githubOnlyRoutes = scriptedProvider([{method: "PUT", path: "/pulls/7/merge", payload: {message: ""}}])

  await assert.rejects(
    () => createProviderClient(gateConfig(), githubOnlyRoutes.fetchImpl, "fixture-token").mergePullRequest(7, gateHead),
    /refused the normal merge of pull request 7/u
  )

  assert.deepEqual(githubOnlyRoutes.calls, [
    `POST /api/v1/repos/${gateIdentity.owner}/${gateIdentity.repo}/pulls/7/merge {"Do":"merge","head_commit_id":"${gateHead}"}`
  ], "the fixture must refuse the mismatched verb rather than serve it")
})

test("the shipped command refuses to merge or publish while the required matrix is pending at the exact head", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const baselineCommit = revParse(context.origin, "master")
    const preparedCommit = prepareProtectedBump(context)
    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {mergeable: true})},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: providerGeneration(preparedCommit, [
        providerRow("TensorBuzz: Lint", "pending"),
        providerRow("TensorBuzz: Tests", "success")
      ])}
    ], 7)

    assert.ok(failure, "pending required CI must refuse the shipped command")
    assert.match(output, /gate is not satisfied/u)
    assert.match(output, /context "TensorBuzz: Lint" reports pending/u)

    assertNoGateMutation(context, 7)
    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must not move")
    assert.equal(originRef(context, "refs/heads/release/v1.0.1"), preparedCommit, "the candidate must stay where the flow prepared it")
  })
})

test("the shipped command merges and publishes the exact candidate once the generation completes with successes", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    const mergeCommit = simulateProviderMerge(context, preparedCommit)
    writeGateConfig(context)
    clearCommands(context)

    const open = providerPull(7, preparedCommit, {mergeable: true})
    const merged = providerPull(7, preparedCommit, {merged: true, mergeCommitSha: mergeCommit})
    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: open},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green},
      {method: "GET", path: "/pulls/7", payload: open},
      {method: "POST", path: "/pulls/7/merge", payload: {message: ""}},
      {method: "GET", path: "/pulls/7", payload: merged}
    ], 7)

    assert.equal(failure, undefined, `the gated candidate must complete after success:\n${output}`)
    assert.match(output, new RegExp(`gated at ${preparedCommit} and merged as ${mergeCommit}`, "u"))

    const commands = commandsOf(context)
    assert.ok(commands.some((line) => line.startsWith("POST ") && line.includes("/pulls/7/merge")), "the merge must go through the provider's normal endpoint")
    assert.ok(ranCommand(commands, "npm publish"), "the finish step publishes the gated candidate")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0", "my-pkg@1.0.1"])

    const publishedSource = JSON.parse(git(context.work, ["show", "v1.0.1:package.json"]))

    assert.equal(publishedSource.version, "1.0.1", "the published artifact must come from the exact tagged source")
    assert.equal(originRef(context, "refs/heads/master"), mergeCommit, "the merge commit the provider reports must be the published source")
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the tag must still name the gated candidate")
  })
})

test("the shipped command refuses a head that moved after the gate read instead of re-deciding from stale evidence", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {mergeable: true})},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green},
      {method: "GET", path: "/pulls/7", payload: providerPull(7, movedHead, {mergeable: true})}
    ], 7)

    assert.ok(failure, "a head that moved after the verdict must refuse the flow")
    assert.match(output, new RegExp(`head moved from the gated head ${preparedCommit} to ${movedHead}`, "u"))
    assertNoGateMutation(context, 7)
  })
})

test("the shipped command refuses evidence reported for a commit other than the live head", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {mergeable: true})},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: providerGeneration(movedHead, [
        providerRow("TensorBuzz: Lint", "success"),
        providerRow("TensorBuzz: Tests", "success")
      ])},
      {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {mergeable: true})}
    ], 7)

    assert.ok(failure, "a verdict read for another commit must not authorize this source")
    assert.match(output, new RegExp(`head moved from the gated head ${movedHead}`, "u"))
    assertNoGateMutation(context, 7)
  })
})

test("the shipped command refuses to publish a merged candidate whose merge rewrote the tagged source", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)

    // A squash merge puts a new commit on master while the annotated tag still names the original candidate.
    git(context.work, ["checkout", "-B", "squashed-merge-simulation", "master"])
    git(context.work, ["cherry-pick", preparedCommit])
    git(context.work, ["commit", "--amend", "-m", "squashed bump of the patch version"])
    const squashedCommit = revParse(context.work, "HEAD")

    assert.notEqual(squashedCommit, preparedCommit, "the simulated squash must be a different commit than the candidate")

    git(context.work, ["push", "origin", `${squashedCommit}:refs/heads/master`])
    git(context.work, ["checkout", "master"])

    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])
    const mergedRead = {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {merged: true, mergeCommitSha: squashedCommit})}

    const {failure, output} = runGateCli(context, [mergedRead, {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green}, mergedRead], 7)

    assert.ok(failure, "a merge that rewrote the tagged source must refuse publication")
    assert.match(output, /rewrote the tagged source/u)
    assertNoGateMutation(context, 7)
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the tag must still name the candidate it was prepared for")
  })
})

test("the shipped command fails closed when origin's tag has moved away from the gated commit", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    const mergeCommit = simulateProviderMerge(context, preparedCommit)

    git(context.origin, ["update-ref", "-d", "refs/tags/v1.0.1"])

    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])
    const mergedRead = {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {merged: true, mergeCommitSha: mergeCommit})}

    const {failure, output} = runGateCli(context, [mergedRead, {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green}, mergedRead], 7)

    assert.ok(failure, "a candidate tag that never reached origin must refuse publication")
    assert.match(output, new RegExp(`origin carries v1\\.0\\.1 at nothing, not the gated commit ${preparedCommit}`, "u"))
    assertNoGateMutation(context, 7)
  })
})
test("the shipped command refuses a gate that declares a different repository than the checkout it runs in", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    prepareProtectedBump(context)
    writeGateConfig(context, {repo: "another-repository"})
    clearCommands(context)

    const {failure, output} = runGateCli(context, [{method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})}], 7)

    assert.ok(failure, "a gate for another repository must refuse before any provider read")
    assert.match(output, /refusing to gate this release on another repository/u)
    assertNoGateMutation(context, 7)
    assert.equal(commandsOf(context).some((line) => line.startsWith("GET ") || line.startsWith("POST ")), false, "a mismatched gate must not read provider state")
  })
})

test("the gate identity normalizes the transport port and userinfo out of the host, so the canonical SSH remote and its HTTPS form name one repository", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    prepareProtectedBump(context)
    writeGateConfig(context, {host: "gate-host.test"})
    clearCommands(context)

    const sshRun = runGateCli(context, [{method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})}], 7, {
      GIT_ORIGIN_URL: `ssh://git@${gateIdentity.host}:2223/${gateIdentity.owner}/${gateIdentity.repo}.git`
    })
    const httpsRun = runGateCli(context, [{method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})}], 7, {
      GIT_ORIGIN_URL: `https://${gateIdentity.host}/${gateIdentity.owner}/${gateIdentity.repo}.git`
    })

    assert.ok(sshRun.failure && httpsRun.failure, "a gate for another host must still refuse")
    assert.equal(sshRun.output, httpsRun.output, "the transport port must not change the repository identity")
    assert.match(sshRun.output, new RegExp(`origin is ${gateIdentity.owner}/${gateIdentity.repo} on ${gateIdentity.host}`, "u"))
    assert.equal(sshRun.output.includes(":2223"), false, "the port is the transport endpoint, not repository identity")
    assert.equal(commandsOf(context).some((line) => line.startsWith("GET ") || line.startsWith("POST ")), false, "a mismatched gate must not read provider state")
  })
})

test("the shipped gate reads provider state for the canonical SSH remote with a transport port and still pins the merge to the gated head", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const baselineCommit = revParse(context.origin, "master")
    const preparedCommit = prepareProtectedBump(context)
    writeGateConfig(context)
    clearCommands(context)

    const open = providerPull(7, preparedCommit, {mergeable: true})
    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: open},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green},
      {method: "GET", path: "/pulls/7", payload: open},
      {
        method: "POST",
        path: "/pulls/7/merge",
        status: 409,
        payload: {message: "head_commit_id does not match the current head of the pull request"}
      }
    ], 7, {GIT_ORIGIN_URL: `ssh://git@${gateIdentity.host}:2223/${gateIdentity.owner}/${gateIdentity.repo}.git`})

    assert.ok(failure, "the run must reach the provider instead of stopping at the identity check")
    assert.match(output, new RegExp(`refused the normal merge of pull request 7 at ${preparedCommit}`, "u"))

    const commands = commandsOf(context)
    assert.ok(
      commands.some((line) => line.startsWith("GET ") && line.includes(`/commits/${preparedCommit}/status`)),
      "a canonical SSH checkout on a transport port must be allowed to read the verdict for its own repository"
    )
    const mergeCall = commands.find((line) => line.includes("/pulls/7/merge"))

    assert.ok(mergeCall, "the merge request must carry the gated head")
    assert.match(mergeCall, new RegExp(`"head_commit_id":"${preparedCommit}"`, "u"))
    assert.equal(ranCommand(commands, "npm publish"), false, "a refused merge must not publish")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must not move")
  })
})

test("a remote carrying a transport port still refuses a different host, owner or repository before any provider read", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    prepareProtectedBump(context)
    writeGateConfig(context)

    const mismatches = [
      {label: "host", url: `ssh://git@other.test:2223/${gateIdentity.owner}/${gateIdentity.repo}.git`},
      {label: "owner", url: `ssh://git@${gateIdentity.host}:2223/other-owner/${gateIdentity.repo}.git`},
      {label: "repository", url: `ssh://git@${gateIdentity.host}:2223/${gateIdentity.owner}/another-repository.git`}
    ]

    for (const mismatch of mismatches) {
      clearCommands(context)

      const {failure, output} = runGateCli(context, [{method: "GET", path: "/pulls/7", payload: providerPull(7, gateHead, {mergeable: true})}], 7, {
        GIT_ORIGIN_URL: mismatch.url
      })

      assert.ok(failure, `a gate for another ${mismatch.label} must refuse before any provider read`)
      assert.match(output, /refusing to gate this release on another repository/u)
      assertNoGateMutation(context, 7)
      assert.equal(commandsOf(context).some((line) => line.startsWith("GET ") || line.startsWith("POST ")), false, `a mismatched ${mismatch.label} must not read provider state`)
    }
  })
})

test("the shipped command refuses a candidate that is not the latest release tag so a retry cannot select a different release", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    prepareProtectedBump(context)

    // The pull request points at the older tagged commit while the latest tag names a different release.
    const olderCandidate = revParse(context.origin, "master")
    const pullRead = {method: "GET", path: "/pulls/7", payload: providerPull(7, olderCandidate, {merged: true, mergeCommitSha: olderCandidate})}

    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(olderCandidate, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    const {failure, output} = runGateCli(context, [pullRead, {method: "GET", path: `/commits/${olderCandidate}/status`, payload: green}, pullRead], 7)

    assert.ok(failure, "a candidate that is not the latest tag must refuse")
    assert.match(output, /gated candidate v1\.0\.0 is not the latest annotated release tag \(v1\.0\.1\)/u)
    assertNoGateMutation(context, 7)
  })
})

test("the shipped command pins the Forgejo merge request to the gated head and stops when the provider refuses it", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const baselineCommit = revParse(context.origin, "master")
    const preparedCommit = prepareProtectedBump(context)
    writeGateConfig(context)
    clearCommands(context)

    const open = providerPull(7, preparedCommit, {mergeable: true})
    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: open},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green},
      {method: "GET", path: "/pulls/7", payload: open},
      {
        method: "POST",
        path: "/pulls/7/merge",
        status: 409,
        payload: {message: "head_commit_id does not match the current head of the pull request"}
      }
    ], 7)

    assert.ok(failure, "a merge request the provider refuses must stop the flow")
    assert.match(output, new RegExp(`refused the normal merge of pull request 7 at ${preparedCommit}`, "u"))

    const commands = commandsOf(context)
    const mergeCall = commands.find((line) => line.includes("/pulls/7/merge"))

    assert.ok(mergeCall, "the merge request must carry the gated head, not only the pull request number")
    assert.match(mergeCall, /^POST /u, "Forgejo's merge route is POST")
    assert.match(mergeCall, new RegExp(`"head_commit_id":"${preparedCommit}"`, "u"))
    assert.equal(ranCommand(commands, "npm publish"), false, "a refused merge must not publish")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must not move")
  })
})

test("the shipped command sends GitHub's documented merge verb and sha field, and a stale head publishes nothing", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const baselineCommit = revParse(context.origin, "master")
    const preparedCommit = prepareProtectedBump(context)
    const githubIdentity = {provider: "github", host: "github.com", owner: "fixture-owner", repo: "fixture-repository"}

    writeGateConfig(context, githubIdentity)
    clearCommands(context)

    const open = providerPull(7, preparedCommit, {mergeable: true})
    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])

    // The fixture scripts only the route GitHub documents: PUT with `sha`. A POST merge request finds no
    // entry, so the fixture itself refuses the wrong verb instead of serving it.
    const {failure, output} = runGateCli(context, [
      {method: "GET", path: "/pulls/7", payload: open},
      {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green},
      {method: "GET", path: "/pulls/7", payload: open},
      {
        method: "PUT",
        path: "/pulls/7/merge",
        status: 409,
        payload: {message: "sha does not match the current head of the pull request"}
      }
    ], 7, {GIT_ORIGIN_URL: `git@${githubIdentity.host}:${githubIdentity.owner}/${githubIdentity.repo}.git`})

    assert.ok(failure, "a stale head must stop the flow")
    assert.match(output, new RegExp(`refused the normal merge of pull request 7 at ${preparedCommit}`, "u"))

    const commands = commandsOf(context)
    const mergeCall = commands.find((line) => line.includes("/pulls/7/merge"))

    assert.ok(mergeCall, "the merge request must carry the gated head, not only the pull request number")
    assert.match(mergeCall, new RegExp(`^PUT /repos/${githubIdentity.owner}/${githubIdentity.repo}/pulls/7/merge`, "u"), "GitHub's merge route is PUT")
    assert.match(mergeCall, new RegExp(`"merge_method":"merge","sha":"${preparedCommit}"`, "u"))
    assert.equal(
      commands.some((line) => line.startsWith("POST ") && line.includes("/pulls/7/merge")),
      false,
      "the GitHub adapter must not post a merge request"
    )
    assert.equal(ranCommand(commands, "npm publish"), false, "a refused merge must not publish")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
    assert.equal(originRef(context, "refs/heads/master"), baselineCommit, "the protected default branch must not move")
  })
})

test("the shipped command refuses a candidate superseded between the gate and the finish worktree boundary", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    const mergeCommit = simulateProviderMerge(context, preparedCommit)
    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])
    const merged = providerPull(7, preparedCommit, {merged: true, mergeCommitSha: mergeCommit})
    // The newer annotated tag lands on origin while the flow is already inside its own transaction.
    const readback = {
      method: "GET",
      path: "/pulls/7",
      payload: merged,
      sideEffect: ["-c", "user.email=release-patch-test@example.com", "-c", "user.name=release-patch-test", "tag", "-a", "v1.0.2", mergeCommit, "-m", "v1.0.2"]
    }

    const {failure, output} = runGateCli(context, [{method: "GET", path: "/pulls/7", payload: merged}, {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green}, readback], 7)

    assert.ok(failure, "a candidate superseded inside the transaction must stop the finish")
    assert.match(output, new RegExp(`the gated candidate v1\\.0\\.1 at commit ${preparedCommit}`, "u"))
    assert.match(output, /no longer the release resolved at the finish worktree boundary/u)
    assertNoGateMutation(context, 7)
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the gated candidate tag must stay where the flow prepared it")
  })
})

test("the shipped command refuses a candidate superseded between the worktree boundary and the publication boundary", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)
    const mergeCommit = simulateProviderMerge(context, preparedCommit)
    writeGateConfig(context)
    clearCommands(context)

    const green = providerGeneration(preparedCommit, [providerRow("TensorBuzz: Lint", "success"), providerRow("TensorBuzz: Tests", "success")])
    const readback = {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {merged: true, mergeCommitSha: mergeCommit})}

    const {failure, output} = runGateCli(
      context,
      [readback, {method: "GET", path: `/commits/${preparedCommit}/status`, payload: green}, readback],
      7,
      {DRYRUN_SUPERSEDE_TAG: "v1.0.2", DRYRUN_SUPERSEDE_TO: mergeCommit}
    )

    assert.ok(failure, "a candidate superseded during the lifecycle gates must stop the publication")
    assert.match(output, /no longer the release resolved at the publication boundary/u)

    const commands = commandsOf(context)

    assert.ok(ranCommand(commands, "npm publish --dry-run"), "the run reaches the gates before the publication boundary")
    assert.equal(commands.some((line) => line.startsWith("npm publish") && !line.includes("--dry-run")), false, "the refused publication must not publish")
    assert.equal(commands.some((line) => line.startsWith("POST")), false, "a merged candidate must not be merged again")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), preparedCommit, "the gated candidate tag must stay where the flow prepared it")
  })
})

test("the shipped command documents the pull-request owner flow in CLI help without touching release state", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], gitignore: gateGitignore}, (context) => {
    const result = runCli(context, {args: ["--help"]})

    assert.equal(result.failure, undefined, `expected help to succeed:\n${result.output}`)
    assert.match(result.output, /release-patch --finish-through-pr <pull request number>/u)
    assert.match(result.output, /release-patch --retire-candidate <pull request number> \[--branch <name>\]/u)
    assertNoReleaseMutations(commandsOf(context))
  })
})

// --- Retiring a rejected candidate: the tag and commit stay, a fresh immutable candidate is prepared. ---

/**
 * Runs the retirement flow against the scripted provider.
 * @param {ScenarioContext} context The scenario context.
 * @param {Array<{method: string, path: string, payload: unknown, status?: number, sideEffect?: string[]}>} scripted Routes to serve in order.
 * @param {Record<string, string>} [extraEnv] Additional fixture controls.
 * @returns {{failure?: Error & {status?: number}, stdout: string, stderr: string, output: string}} The run result.
 */
function runRetireCli(context, scripted, extraEnv = {}) {
  return runGateCli(context, scripted, 7, extraEnv, ["--retire-candidate"])
}

/**
 * Asserts a retirement prepared exactly one fresh candidate push, read exactly one provider route and
 * published nothing: the flow prepares a candidate, it never merges or ships one.
 * @param {string[]} commands The recorded command lines.
 * @param {string} branch Fresh candidate branch.
 * @param {string} releaseTag Fresh candidate tag.
 */
function assertRetirementPreparedFreshCandidate(commands, branch, releaseTag) {
  assertPushTargetsReleaseBranch(commands, branch, releaseTag)
  assert.equal(commands.filter((line) => line.startsWith("GET ")).length, 1, "the retirement reads the candidate pull request and no check generation")
  assert.equal(commands.some((line) => line.startsWith("POST")), false, "a retirement never merges anything")
}

/**
 * Asserts a refused retirement prepared nothing at all.
 * @param {ScenarioContext} context The scenario context.
 * @param {string[]} [expectedRegistry] The specs the fixture must still hold published.
 */
function assertRetirementPreparedNothing(context, expectedRegistry = ["my-pkg@1.0.0"]) {
  const commands = commandsOf(context)

  assert.equal(commands.some(isReleaseMutation), false, `a refused retirement may not mutate release state: ${commands.join("\n")}`)
  assert.equal(originRef(context, "refs/heads/release/v1.0.2"), null, "no fresh candidate branch may reach origin")
  assert.equal(originRef(context, "refs/tags/v1.0.2"), null, "no fresh candidate tag may reach origin")
  assertRegistryUnchanged(context, expectedRegistry)
}

test("the retirement keeps the rejected candidate and prepares the next patch as a fresh candidate on its own branch", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const baselineMaster = revParse(context.origin, "master")
    const retiredCommit = prepareProtectedBump(context)

    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, retiredCommit, {mergeable: true, headRef: "release/v1.0.1"})}
    ], {GIT_PROTECTED_MASTER: "1"})

    assert.equal(failure, undefined, `expected the retirement to prepare a fresh candidate:\n${output}`)
    assert.match(output, /retiring v1\.0\.1 \(tag object [0-9a-f]{40} at commit [0-9a-f]{40}, pull request 7 unmerged/u)
    assert.match(output, /my-pkg@1\.0\.1 absent from npm/u)
    assert.match(output, /Preparing v1\.0\.2 as the fresh candidate/u)

    assertRetirementPreparedFreshCandidate(commandsOf(context), "release/v1.0.2", "v1.0.2")

    const freshCommit = originRef(context, "refs/heads/release/v1.0.2")

    assert.ok(freshCommit !== null, "origin must carry the fresh candidate branch")
    assert.notEqual(freshCommit, retiredCommit, "the fresh candidate is new immutable source, never the retired commit")
    assert.equal(originRef(context, "refs/tags/v1.0.2^{commit}"), freshCommit, "the fresh candidate carries its own annotated tag at its own commit")
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), retiredCommit, "the retired tag must still name the rejected candidate commit")
    assert.equal(originRef(context, "refs/heads/release/v1.0.1"), retiredCommit, "the retired candidate branch must stay exactly where it was prepared")
    assert.equal(originRef(context, "refs/heads/master"), baselineMaster, "the protected default branch must not move")
    assertRegistryUnchanged(context, ["my-pkg@1.0.0"])
  })
})

test("the retirement refuses a candidate npm already holds, because that tag is a shipped release", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const retiredCommit = prepareProtectedBump(context)

    writeGateConfig(context)
    writeFileSync(context.registryFile, JSON.stringify(["my-pkg@1.0.0", "my-pkg@1.0.1"]))
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, retiredCommit, {mergeable: true, headRef: "release/v1.0.1"})}
    ])

    assert.ok(failure, "a published version is a release record, not a candidate")
    assert.match(output, /my-pkg@1\.0\.1 is published on npm, so annotated v1\.0\.1 is a release record/u)
    assert.equal(commandsOf(context).some((line) => line.startsWith("GET ")), false, "the registry guard refuses before any provider read")
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), retiredCommit, "the tag must stay where it is")
    assertRetirementPreparedNothing(context, ["my-pkg@1.0.0", "my-pkg@1.0.1"])
  })
})

test("the retirement refuses a candidate whose tagged commit already reached the default branch and points at resume", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)

    simulateProviderMerge(context, preparedCommit)
    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [])

    assert.ok(failure, "a candidate that reached master is finished by resume, never retired")
    assert.match(output, new RegExp(`v1\\.0\\.1 commit ${preparedCommit} is already an ancestor of origin/master`, "u"))
    assert.match(output, /Run `release-patch --resume` to publish exactly v1\.0\.1/u)
    assert.equal(commandsOf(context).some((line) => line.startsWith("GET ")), false, "the ancestry guard refuses before any provider read")
    assertRetirementPreparedNothing(context)
  })
})

test("the retirement refuses a pull request the provider reports as merged instead of retiring shipped source", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const preparedCommit = prepareProtectedBump(context)

    // A squash merge puts different source on master while the tag still names the candidate, so the
    // ancestry guard passes and only the provider's own merged verdict can refuse this state.
    git(context.work, ["checkout", "-B", "squashed-merge-simulation", "master"])
    git(context.work, ["cherry-pick", preparedCommit])
    git(context.work, ["commit", "--amend", "-m", "squashed bump of the patch version"])
    const squashedCommit = revParse(context.work, "HEAD")

    git(context.work, ["push", "origin", `${squashedCommit}:refs/heads/master`])
    git(context.work, ["checkout", "master"])

    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, preparedCommit, {merged: true, mergeCommitSha: squashedCommit, headRef: "release/v1.0.1"})}
    ])

    assert.ok(failure, "a merged pull request cannot be retired")
    assert.match(output, /pull request 7 is merged, so v1\.0\.1 reached the default branch/u)
    assertRetirementPreparedNothing(context)
  })
})

test("the retirement refuses a pull request that is not the candidate's own bump pull request", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const retiredCommit = prepareProtectedBump(context)

    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [
      {method: "GET", path: "/pulls/7", payload: providerPull(7, retiredCommit, {mergeable: true, headRef: "feature/some-other-work"})}
    ])

    assert.ok(failure, "a pull request that does not own the candidate cannot retire it")
    assert.match(output, /pull request 7 is not the bump pull request for v1\.0\.1: its head branch is feature\/some-other-work, not release\/v1\.0\.1/u)
    assertRetirementPreparedNothing(context)
  })
})

test("the retirement refuses when origin moves the candidate tag while the provider read runs", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], published: ["my-pkg@1.0.0"], gitignore: gateGitignore}, (context) => {
    const retiredCommit = prepareProtectedBump(context)

    git(context.work, ["checkout", "-B", "repaired-candidate", "release/v1.0.1"])
    git(context.work, ["commit", "--allow-empty", "-m", "repaired candidate source"])

    const repairedCommit = revParse(context.work, "HEAD")

    git(context.work, ["push", "origin", `${repairedCommit}:refs/heads/release/v1.0.1`])
    git(context.work, ["checkout", "master"])

    writeGateConfig(context)
    clearCommands(context)

    const {failure, output} = runRetireCli(context, [
      {
        method: "GET",
        path: "/pulls/7",
        payload: providerPull(7, repairedCommit, {mergeable: true, headRef: "release/v1.0.1"}),
        sideEffect: ["update-ref", "refs/tags/v1.0.1", repairedCommit]
      }
    ])

    assert.ok(failure, "a candidate tag that moved during the provider read is a raced state, not a retirement")
    assert.match(output, new RegExp(`origin no longer carries v1\\.0\\.1 at tag object [0-9a-f]{40} commit ${retiredCommit} after the retirement read its pull request`, "u"))
    assert.equal(originRef(context, "refs/tags/v1.0.1^{commit}"), repairedCommit, "the retirement must not move or restore the tag it refused to retire")
    assertRetirementPreparedNothing(context)
  })
})

test("--retire-candidate requires a pull request number and a Git-acceptable branch before anything runs", () => {
  withRelease({name: "my-pkg", scripts: {}, packageLock: true, annotatedTags: ["v1.0.0"], gitignore: gateGitignore}, (context) => {
    assertBlocked(context, /--retire-candidate requires a pull request number/u, {args: ["--retire-candidate"]})
    assertBlocked(context, /--retire-candidate requires a pull request number/u, {args: ["--retire-candidate", "0"]})
    assertBlocked(context, /--retire-candidate requires a pull request number/u, {args: ["--retire-candidate", "7", "--branch", "release/../v1.0.2"]})
  })
})
