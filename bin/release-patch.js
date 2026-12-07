#!/usr/bin/env node
import {execFileSync, execSync, spawnSync} from "node:child_process"
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import validateNpmPackageName from "validate-npm-package-name"
import {createProviderClient, evaluateRequiredChecks, parseGateConfig} from "./ci-gate.js"

// `preversion` runs before the version bump, and publish hooks run after the push.
const releaseLifecycleScriptNames = ["version", "postversion"]

// The intended release commit carries exactly these version manifests and nothing else; they are
// staged by name so a stray secret or build artifact can never be swept into the release with them.
const versionManifestFiles = ["package.json", "package-lock.json", "npm-shrinkwrap.json"]

// npm's read path can lag a successful publish. This bounded schedule checks for up to 150 seconds:
// quickly at first, then at 30-second intervals so ordinary propagation does not look like failure.
const registryVisibilityWaitSeconds = [1, 2, 4, 8, 15, 30, 30, 30, 30]
const registryVisibilityAttempts = registryVisibilityWaitSeconds.length + 1
const registryVisibilityWindowSeconds = registryVisibilityWaitSeconds.reduce((total, seconds) => total + seconds, 0)

const helpText = `Usage:
  release-patch
  release-patch --resume
  release-patch --bump-branch [--branch <name>]
  release-patch --finish-through-pr <pull request number>
  release-patch --retire-candidate <pull request number> [--branch <name>]
  release-patch --reconcile-published X.Y.Z --expected-git-head <40-character lowercase SHA>
  release-patch --bootstrap-published X.Y.Z --expected-git-head <40-character lowercase SHA>
  release-patch --help`

/** @param {string} command The shell command to run, inheriting stdio. */
function run(command) {
  execSync(command, {stdio: "inherit"})
}

/**
 * Runs a command with explicit arguments and no shell, so dynamic values cannot be interpreted
 * as shell syntax. Use this whenever untrusted package metadata crosses the process boundary.
 * @param {string} file The executable to run.
 * @param {string[]} args The arguments passed verbatim to the executable.
 */
function runArgs(file, args) {
  execFileSync(file, args, {stdio: "inherit"})
}

/**
 * Runs a command with explicit arguments and captures stdout.
 * @param {string} file The executable to run.
 * @param {string[]} args The arguments passed verbatim to the executable.
 * @returns {string} The command's stdout.
 */
function runCaptureArgs(file, args) {
  return execFileSync(file, args, {encoding: "utf8", stdio: ["ignore", "pipe", "inherit"]})
}

/**
 * Runs a command with explicit arguments while capturing both output streams for fail-closed status
 * classification. Callers must not print the captured output because it crosses an external boundary.
 * @param {string} file The executable to run.
 * @param {string[]} args The arguments passed verbatim to the executable.
 * @returns {string} The command's stdout.
 */
function runCaptureAllArgs(file, args) {
  return execFileSync(file, args, {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]})
}

/**
 * Runs a command and captures its stdout so it can drive release decisions.
 * @param {string} command The shell command to run.
 * @returns {string} The command's stdout.
 */
function runCapture(command) {
  return execSync(command, {encoding: "utf8", stdio: ["ignore", "pipe", "inherit"]})
}

// Each component is a plain non-negative integer with no leading zeros, matching semver's
// numeric-identifier grammar; this rejects forms like `v01.2.3` instead of canonicalizing them.
/** Matches an exact `vX.Y.Z` release tag with no pre-release or build metadata. */
const releaseTagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u

/** @typedef {{kind: string, help: boolean, resume: boolean, bumpBranch?: boolean, branch?: string, finishThroughPr?: number, retireCandidate?: number, reconcilePublished?: string, bootstrapPublished?: string, expectedGitHead?: string}} CliMode */

/**
 * Parses the CLI invocation, accepting only the documented flags and rejecting anything else so a
 * typo can never be silently ignored and run a destructive default.
 * @param {string[]} argv The full `process.argv`.
 * @returns {CliMode} The parsed release mode.
 */
function parseCliArgs(argv) {
  const args = argv.slice(2)

  if (args.length === 0) return {kind: "normal", help: false, resume: false}
  const parser = cliModeParsers.get(args[0])

  if (parser !== undefined) return parser(args)

  throw new Error(
    `release-patch: unknown argument ${JSON.stringify(args[0])}. Supported modes are --resume, --bump-branch, ` +
    "--finish-through-pr <pull request number>, --retire-candidate <pull request number>, " +
    "--reconcile-published X.Y.Z --expected-git-head <SHA>, and " +
    "--bootstrap-published X.Y.Z --expected-git-head <SHA>; run without flags for a normal patch release. " +
    "Reconcile consecutive published gaps by invoking each version separately with its own reviewed SHA."
  )
}

/**
 * @param {string[]} args CLI arguments beginning with --help.
 * @returns {CliMode} Help mode.
 */
function parseHelpArgs(args) {
  if (args.length === 1) return {kind: "help", help: true, resume: false}
  throw new Error("release-patch: --help cannot be combined with another release mode or argument.")
}

/**
 * @param {string[]} args CLI arguments beginning with --resume.
 * @returns {CliMode} Resume mode.
 */
function parseResumeArgs(args) {
  if (args.length === 1) return {kind: "resume", help: false, resume: true}
  throw new Error("release-patch: --resume cannot be combined with another release mode or argument.")
}

/**
 * Parses the protected-default-branch bump mode. The branch name is optional; when supplied it must be
 * a Git-acceptable ref name, checked before any release mutation so a bad name cannot be pushed.
 * @param {string[]} args CLI arguments beginning with --bump-branch.
 * @returns {CliMode} Protected-default-branch bump mode.
 */
function parseBumpBranchArgs(args) {
  if (args.length === 1) return {kind: "bumpBranch", help: false, resume: false, bumpBranch: true}

  const branch = parseBumpBranchNameArg(args)

  if (branch !== null) return {kind: "bumpBranch", help: false, resume: false, bumpBranch: true, branch}

  return throwInvalidBumpBranchArgs()
}

/**
 * @param {string[]} args CLI arguments following --bump-branch.
 * @returns {string | null} The supplied branch name, or null when the override is absent or unstorable.
 */
function parseBumpBranchNameArg(args) {
  if (args.length !== 3 || args[1] !== "--branch") return null

  return gitSucceeds(["check-ref-format", `refs/heads/${args[2]}`]) ? args[2] : null
}

/**
 * Parses the pull-request owner flow. The number is required and must be a plain positive integer, so a
 * typo cannot send the flow to a different pull request.
 * @param {string[]} args CLI arguments beginning with --finish-through-pr.
 * @returns {CliMode} Pull-request owner flow mode.
 */
function parseFinishThroughPrArgs(args) {
  if (args.length !== 2 || !/^[1-9]\d*$/u.test(args[1])) {
    throw new Error("release-patch: --finish-through-pr requires exactly one pull request number, for example `--finish-through-pr 238`.")
  }

  return {kind: "finishThroughPr", help: false, resume: false, finishThroughPr: Number(args[1])}
}

/**
 * @param {string[]} args CLI arguments beginning with --retire-candidate.
 * @returns {CliMode} Retirement mode.
 */
function parseRetireCandidateArgs(args) {
  const branch = parseRetireCandidateBranchArg(args)

  if (branch === null || !isPullRequestNumber(args[1])) throwInvalidRetireCandidateArgs()

  return {kind: "retireCandidate", help: false, resume: false, retireCandidate: Number(args[1]), ...branch}
}

/**
 * Reads the optional branch override that follows the pull request number.
 * @param {string[]} args CLI arguments beginning with --retire-candidate.
 * @returns {{branch?: string} | null} The override map, or null when the invocation is malformed.
 */
function parseRetireCandidateBranchArg(args) {
  if (args.length === 2) return {}

  return isNamedBranchOverride(args) ? {branch: args[3]} : null
}

/**
 * @param {string[]} args CLI arguments beginning with --retire-candidate <number>.
 * @returns {boolean} Whether they are exactly `--branch <Git-acceptable branch name>`.
 */
function isNamedBranchOverride(args) {
  return args.length === 4 && args[2] === "--branch" && gitSucceeds(["check-ref-format", `refs/heads/${args[3]}`])
}

/**
 * A pull request number must be a plain positive integer, so a typo cannot retire a different candidate.
 * @param {string | undefined} value Candidate number.
 * @returns {boolean} Whether it names one pull request.
 */
function isPullRequestNumber(value) {
  return typeof value === "string" && /^[1-9]\d*$/u.test(value)
}

/**
 * @param {string[]} args CLI arguments beginning with --reconcile-published.
 * @returns {CliMode} Reconcile mode.
 */
function parseReconcileArgs(args) {
  if (args.length !== 4) throwInvalidReconcileArgs()
  if (parseReleaseTag(`v${args[1]}`) === null) throwInvalidReconcileArgs()

  return {
    kind: "reconcilePublished",
    help: false,
    resume: false,
    reconcilePublished: args[1],
    expectedGitHead: parseExpectedGitHead(args[2], args[3], throwInvalidReconcileArgs)
  }
}

/**
 * @param {string[]} args CLI arguments beginning with --bootstrap-published.
 * @returns {CliMode} Bootstrap mode.
 */
function parseBootstrapArgs(args) {
  if (args.length !== 4) throwInvalidBootstrapArgs()
  if (parseReleaseTag(`v${args[1]}`) === null) throwInvalidBootstrapArgs()

  return {
    kind: "bootstrapPublished",
    help: false,
    resume: false,
    bootstrapPublished: args[1],
    expectedGitHead: parseExpectedGitHead(args[2], args[3], throwInvalidBootstrapArgs)
  }
}

/** @type {Map<string, (args: string[]) => CliMode>} */
const cliModeParsers = new Map([
  ["--help", parseHelpArgs],
  ["--resume", parseResumeArgs],
  ["--bump-branch", parseBumpBranchArgs],
  ["--finish-through-pr", parseFinishThroughPrArgs],
  ["--retire-candidate", parseRetireCandidateArgs],
  ["--reconcile-published", parseReconcileArgs],
  ["--bootstrap-published", parseBootstrapArgs]
])

/**
 * @param {string} flag Expected flag.
 * @param {string} sha Expected SHA.
 * @param {() => never} invalidArgs Mode-specific invalid-argument error.
 * @returns {string} Validated SHA.
 */
function parseExpectedGitHead(flag, sha, invalidArgs) {
  if (flag !== "--expected-git-head") invalidArgs()
  if (!/^[0-9a-f]{40}$/u.test(sha)) invalidArgs()
  return sha
}

/**
 * @returns {never} Always throws.
 */
function throwInvalidReconcileArgs() {
  throw new Error(
    "release-patch: reconciliation requires `--reconcile-published X.Y.Z --expected-git-head <40-character lowercase SHA>`."
  )
}

/**
 * @returns {never} Always throws.
 */
function throwInvalidBootstrapArgs() {
  throw new Error(
    "release-patch: published-baseline bootstrap requires `--bootstrap-published X.Y.Z " +
    "--expected-git-head <40-character lowercase SHA>`."
  )
}

/**
 * @returns {never} Always throws.
 */
function throwInvalidBumpBranchArgs() {
  throw new Error(
    "release-patch: --bump-branch takes no argument, or `--branch <Git-acceptable branch name>`. " +
    "The default branch is `release/v<version>`."
  )
}

/**
 * @returns {never} Always throws.
 */
function throwInvalidRetireCandidateArgs() {
  throw new Error(
    "release-patch: --retire-candidate requires a pull request number, for example `--retire-candidate 248`, " +
    "optionally with `--branch <Git-acceptable branch name>` for the fresh candidate. The default branch is " +
    "`release/v<new version>`."
  )
}

/**
 * Reads the consuming package's `package.json` from the current working directory.
 * @returns {{name?: string, version?: string, private?: boolean, scripts?: Record<string, string>}} The parsed package manifest.
 */
function readPackageJson() {
  const packageJsonPath = resolve(process.cwd(), "package.json")

  return JSON.parse(readFileSync(packageJsonPath, "utf8"))
}

/**
 * Reads and validates the consuming manifest, ensuring it can actually be published before the
 * release makes any side effects.
 * @returns {{name: string, version?: string, private?: boolean, scripts?: Record<string, string>}} The validated manifest.
 */
function readValidatedPackageJson() {
  const packageJson = readPackageJson()

  if (typeof packageJson.name !== "string" || packageJson.name.trim() === "") {
    throw new Error(
      'release-patch: package.json is missing a valid "name"; a published package must declare a non-empty name.'
    )
  }

  ensureValidPackageName(packageJson.name)

  if (packageJson.private === true) {
    throw new Error(
      `release-patch: package ${packageJson.name} is marked "private": true and cannot be published to npm; ` +
      "remove the private flag or use a different release process."
    )
  }

  return /** @type {{name: string, version?: string, private?: boolean, scripts?: Record<string, string>}} */ (packageJson)
}

/**
 * Rejects a name npm itself would refuse to publish. Reusing npm's maintained grammar lets valid
 * scoped names through while catching bad characters, capitals, length and reserved names.
 * @param {string} name The package name from the manifest.
 */
function ensureValidPackageName(name) {
  const nameCheck = validateNpmPackageName(name)

  if (nameCheck.validForNewPackages) return

  throw new Error(
    `release-patch: package.json "name" ${JSON.stringify(name)} is not a valid npm package name: ` +
    `${packageNameProblems(nameCheck)}.`
  )
}

/**
 * Summarizes why npm rejected a package name.
 * @param {{errors?: string[], warnings?: string[]}} nameCheck The validation result.
 * @returns {string} The joined problems, or a generic fallback.
 */
function packageNameProblems(nameCheck) {
  const problems = [...(nameCheck.errors ?? []), ...(nameCheck.warnings ?? [])]

  return problems.length > 0 ? problems.join("; ") : "npm would reject it on publish"
}

/** Fails the release when the working tree is dirty so stray changes cannot leak into the release commit. */
function ensureCleanWorkingTree() {
  const status = runCapture("git status --porcelain")

  if (status.trim() !== "") {
    throw new Error(
      "release-patch: the working tree has uncommitted changes; commit, stash or discard them before releasing " +
      "so the release commit contains only the version bump."
    )
  }
}

// npm resolves its own config paths, and those files — not `npm config get _authToken`, which npm
// refuses to print — are the only place a configured credential can be recognised.
const npmConfigPathKeys = ["userconfig", "globalconfig"]

/** Matches an npmrc credential line, capturing the registry it is scoped to; a global entry captures none. */
const npmAuthTokenConfigLine = /^\s*(?:\/\/(\S+)\/:\s*)?_auth(?:Token)?\s*=\s*\S/u

/** Environment variables the release reads a registry credential from. */
const npmTokenEnvironmentNames = ["NPM_TOKEN", "NODE_AUTH_TOKEN"]

/** Stands for a credential npm's config files configure without a registry scope. */
const npmGlobalAuthKey = "*"

/**
 * @param {string} key An npm config key.
 * @returns {string} The value npm reports for it, or an empty string when npm reports none.
 */
function npmConfigValue(key) {
  try {
    const value = runCaptureArgs("npm", ["config", "get", key]).trim()

    return value === "undefined" ? "" : value
  } catch {
    return ""
  }
}

/**
 * @param {string} pathKey npm's config-path key (`userconfig` or `globalconfig`).
 * @returns {string} That file's contents, or an empty string when npm reports no readable path.
 */
function npmConfigFileContents(pathKey) {
  try {
    return readFileSync(npmConfigValue(pathKey), "utf8")
  } catch {
    return ""
  }
}

/**
 * Collects the registries npm's own config files already carry a credential for. Only each line's key is
 * read; a configured value is never returned, printed or copied anywhere.
 * @returns {Set<string>} The registry keys with a configured credential, plus the global sentinel.
 */
function npmConfiguredAuthRegistryKeys() {
  const keys = new Set()

  for (const pathKey of npmConfigPathKeys) addNpmConfigAuthKeys(keys, pathKey)

  return keys
}

/**
 * @param {Set<string>} keys The set to add to.
 * @param {string} pathKey npm's config-path key.
 */
function addNpmConfigAuthKeys(keys, pathKey) {
  for (const line of npmConfigFileContents(pathKey).split("\n")) {
    const key = npmAuthTokenConfigKey(line)
    if (key !== "") keys.add(key)
  }
}

/**
 * @param {string} line One line of an npm config file.
 * @returns {string} The registry key its credential applies to, the global sentinel for an unscoped
 * credential, or an empty string when the line configures no credential.
 */
function npmAuthTokenConfigKey(line) {
  const match = npmAuthTokenConfigLine.exec(line)

  if (match === null) return ""

  return match[1] === undefined ? npmGlobalAuthKey : `//${match[1]}/`
}

/**
 * Normalises a registry URL to the key npm scopes a per-registry credential under (`//host/path/`), the
 * same nerf-darted form an npmrc `_authToken` entry uses.
 * @param {string} registryUrl The registry URL.
 * @returns {string} The key in npm's own form.
 */
function npmRegistryAuthKey(registryUrl) {
  const parsed = new URL(registryUrl)
  const path = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`

  return `//${parsed.host}${path}`
}

/**
 * Asks npm which registry it will publish this package to, honouring a scoped `@scope:registry` setting
 * the same way npm does.
 * @param {string} packageName The validated package name.
 * @returns {string} The registry URL npm selects for the publication.
 */
function npmPublishRegistry(packageName) {
  const scope = packageName.startsWith("@") ? packageName.slice(0, packageName.indexOf("/")) : ""
  const scopedRegistry = scope === "" ? "" : npmConfigValue(`${scope}:registry`)

  return scopedRegistry === "" ? npmConfigValue("registry") : scopedRegistry
}

/**
 * @param {string} packageName The validated package name.
 * @returns {string} The key of the selected publish registry, or an empty string when npm reports no
 * registry that can be parsed.
 */
function npmPublishAuthKey(packageName) {
  try {
    const registry = npmPublishRegistry(packageName)

    return registry === "" ? "" : npmRegistryAuthKey(registry)
  } catch {
    return ""
  }
}

/**
 * The registry credential the environment offers, or undefined when it offers none. The value is handed
 * to npm's own configuration only — never logged, written to a file or placed on a command line.
 * @returns {string | undefined} The token, or undefined when neither variable carries one.
 */
function npmTokenFromEnvironment() {
  for (const name of npmTokenEnvironmentNames) {
    const value = process.env[name]
    if (value !== undefined && value.trim() !== "") return value.trim()
  }

  return undefined
}

/**
 * @param {string} authKey The key of the selected publish registry.
 * @returns {boolean} Whether npm's own config files already scope a credential to that registry.
 */
function npmConfigCarriesScopedCredential(authKey) {
  return npmConfiguredAuthRegistryKeys().has(authKey)
}

/**
 * Configures npm authentication for the registry this release publishes to.
 *
 * npm reads neither a bare NPM_TOKEN nor a bare NODE_AUTH_TOKEN: measured on npm 11.17.0 the publication
 * stops with ENEEDAUTH before any request is made. What npm does authenticate with is a credential scoped
 * to the registry it is contacting, so the token is handed over under npm's own per-registry config key
 * (`npm_config_//host/path/:_authToken`, the environment form of the npmrc entry that reaches the
 * publication request as a bearer header). A credential the operator already scoped to that registry is
 * never overridden and no other registry is touched.
 * @param {string} packageName The validated package name the credential has to publish.
 */
function adoptNpmTokenForPublishRegistry(packageName) {
  const token = npmTokenFromEnvironment()
  const authKey = npmPublishAuthKey(packageName)

  if (token === undefined || authKey === "") return
  if (npmConfigCarriesScopedCredential(authKey)) return

  process.env[`npm_config_${authKey}:_authToken`] = token
}

/**
 * @returns {boolean} Whether any registry credential is available: one in npm's own config files, or one
 * the environment offers for the release to configure.
 */
function npmCredentialAvailable() {
  return npmConfiguredAuthRegistryKeys().size > 0 || npmTokenFromEnvironment() !== undefined
}

/**
 * @returns {boolean} Whether npm's account endpoints accept the current credentials. `false` is not
 * evidence that publication cannot authenticate — those endpoints refuse granular tokens.
 */
function npmWhoamiAccepted() {
  try {
    execSync("npm whoami", {stdio: "ignore"})

    return true
  } catch {
    return false
  }
}

/**
 * Resolves npm authentication without treating a refused account endpoint as "no credentials".
 *
 * `npm whoami` asks npm's account endpoints, which answer 401 for a granular access token even when the
 * same token publishes normally. When it fails, the gate therefore asks only whether a credential exists
 * at all: publication of the package decides whether that credential works, and an interactive
 * `npm login` must not stand in for that decision. The login runs only when no credential exists and the
 * session can answer its prompts; in a non-interactive session the release stops before any mutation
 * with the credential sources named.
 * @param {string} packageName The validated package name the credential has to publish.
 */
function ensureNpmAuth(packageName) {
  const credentialAvailable = npmCredentialAvailable()

  adoptNpmTokenForPublishRegistry(packageName)

  if (npmWhoamiAccepted()) return

  if (credentialAvailable) {
    console.log(
      `release-patch: npm's account endpoints did not accept the configured credential. A granular access token ` +
      `is refused there even when it publishes normally, so publication of ${packageName} decides whether it works.`
    )

    return
  }

  ensureInteractiveNpmLogin(packageName)
}

/**
 * Runs the interactive login only when the session can answer its prompts; otherwise the release aborts
 * before any mutation, naming the credential sources to configure.
 * @param {string} packageName The package the release must authenticate for.
 */
function ensureInteractiveNpmLogin(packageName) {
  if (process.stdin.isTTY) {
    run("npm login")

    return
  }

  throw new Error(
    `release-patch: npm is not authenticated and no registry credential is configured, and this session cannot ` +
    `answer the prompts of an interactive \`npm login\`. Configure a credential before releasing ${packageName}: ` +
    "an `_authToken` entry in npm's user config scoped to the publish registry, or the NPM_TOKEN (or " +
    "NODE_AUTH_TOKEN) environment variable. Never place a token in the repository."
  )
}

/**
 * Ensures the release runs from the latest local `master` synced with `origin/master`.
 * The merge is fast-forward-only: if local master has diverged from origin, the sync fails loudly
 * instead of inventing a merge commit that would then be tagged and published as a release.
 */
function ensureLatestMaster() {
  run("git checkout master")
  run("git fetch origin")
  run("git merge --ff-only origin/master")
}

/** @returns {string} The current branch name. */
function bootstrapBranch() {
  try {
    return runCaptureArgs("git", ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim()
  } catch (error) {
    throw new Error("release-patch: published-baseline bootstrap must be run from the master branch, not detached HEAD.", {cause: error})
  }
}

/** @param {string} branch Current branch name. */
function ensureBootstrapBranchIsMaster(branch) {
  if (branch !== "master") {
    throw new Error(
      `release-patch: published-baseline bootstrap must be run from master, not ${branch}; ` +
      "refusing to move a caller checkout while creating historical release state."
    )
  }
}

/** Fast-forwards bootstrap master with a mode-specific failure diagnostic. */
function syncBootstrapMaster() {
  try {
    ensureLatestMaster()
  } catch (error) {
    throw new Error(
      "release-patch: published-baseline bootstrap requires master to fast-forward cleanly to origin/master; " +
      "the checkout may have diverged, so no historical tag was created.",
      {cause: error}
    )
  }
}

/**
 * @param {string} masterHead Local master SHA.
 * @param {string} originMasterHead Remote-tracking master SHA.
 */
function ensureBootstrapMasterIsAuthoritative(masterHead, originMasterHead) {
  if (masterHead !== originMasterHead) {
    throw new Error(
      `release-patch: published-baseline bootstrap requires local master ${masterHead} to exactly match ` +
      `origin/master ${originMasterHead}; push or remove local-only commits before bootstrapping. No tag was created.`
    )
  }
}

/**
 * Requires bootstrap to start on master and proves synced master is exactly origin/master. Unlike
 * ordinary release modes, bootstrap will not switch away from another caller branch or accept local
 * commits that have not reached the authoritative remote.
 * @returns {string} The exact verified master commit SHA.
 */
function ensureBootstrapMasterCheckout() {
  ensureBootstrapBranchIsMaster(bootstrapBranch())
  syncBootstrapMaster()

  const masterHead = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()
  const originMasterHead = runCaptureArgs("git", ["rev-parse", "--verify", "origin/master"]).trim()

  ensureBootstrapMasterIsAuthoritative(masterHead, originMasterHead)

  return masterHead
}

/**
 * Fetches tags from origin without disturbing local-only tags. A resume may publish a bootstrap tag
 * that has been created locally but not yet pushed, so it must not prune tags that origin lacks.
 */
function fetchTags() {
  runArgs("git", ["fetch", "--no-tags", "origin", "refs/tags/*:refs/tags/*"])
}

/**
 * Syncs tags so origin's tag set is authoritative before a normal release derives the next version.
 * `--prune --prune-tags` deletes local tags that no longer exist on origin (stale or never-pushed
 * local-only tags), and `--force` overwrites a local tag that origin has moved, so derivation can
 * never be driven or blocked by a tag origin does not currently have. Annotated-vs-lightweight
 * semantics are unaffected: force-updated tags keep their original object type.
 */
function fetchOriginAuthoritativeTags() {
  run("git fetch origin --tags --prune --prune-tags --force")
}

/**
 * Parses a git tag into its semver components when it is an exact `vX.Y.Z` release tag.
 * @param {string} tag A single git tag line.
 * @returns {{major: number, minor: number, patch: number} | null} The parsed version or null.
 */
function parseReleaseTag(tag) {
  const trimmed = tag.trim()
  const match = releaseTagPattern.exec(trimmed)

  if (!match) return null

  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number)

  // A well-formed tag can still carry a component too large to represent exactly; fail loudly
  // rather than silently losing precision when deriving or comparing versions.
  if (![major, minor, patch].every((component) => Number.isSafeInteger(component))) {
    throw new Error(
      `release-patch: release tag ${trimmed} has a version component beyond the safe integer range; ` +
      "refusing to guess the next version."
    )
  }

  return {major, minor, patch}
}

/**
 * Renders a parsed version back into its `X.Y.Z` string form.
 * @param {{major: number, minor: number, patch: number}} version The parsed version.
 * @returns {string} The version in `X.Y.Z` form.
 */
function versionString(version) {
  return `${version.major}.${version.minor}.${version.patch}`
}

/**
 * Compares two parsed semver versions.
 * @param {{major: number, minor: number, patch: number}} a The first version.
 * @param {{major: number, minor: number, patch: number}} b The second version.
 * @returns {number} A negative, zero or positive ordering result.
 */
function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

/**
 * Enumerates every tag ref with its object type and keeps only exact stable annotated `vX.Y.Z`
 * release tags. `git for-each-ref` exposes `%(objecttype)`, which is `tag` for an annotated tag
 * object and `commit` for a lightweight tag; only annotated tags are authoritative, so lightweight,
 * malformed, pre-release and build tags are all ignored here.
 * @returns {Array<{tag: string, version: {major: number, minor: number, patch: number}}>} The annotated release tags.
 */
function annotatedReleaseTags() {
  // `%(objecttype)` distinguishes annotated (`tag`) from lightweight (`commit`) tags; the pipe
  // separator is safe because a ref short-name can never contain one.
  const output = runCapture('git for-each-ref --format="%(objecttype)|%(refname:short)" refs/tags')

  /** @type {Array<{tag: string, version: {major: number, minor: number, patch: number}}>} */
  const tags = []

  for (const rawLine of output.split("\n")) {
    const entry = parseTagRefLine(rawLine)

    if (entry !== null) tags.push(entry)
  }

  return tags
}

/**
 * Enumerates exact stable semver tag names regardless of whether they are annotated or lightweight.
 * Bootstrap is valid only before release history exists, so either kind is a collision.
 * @returns {string[]} Stable semver release tag names.
 */
function semverReleaseTags() {
  const output = runCaptureArgs("git", ["for-each-ref", "--format=%(refname:short)", "refs/tags"])

  return output
    .split("\n")
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "" && parseReleaseTag(tag) !== null)
}

/**
 * Parses one `git for-each-ref` line into an annotated release tag, or null for lightweight,
 * malformed, pre-release and build tags.
 * @param {string} rawLine A single `%(objecttype)|%(refname:short)` line.
 * @returns {{tag: string, version: {major: number, minor: number, patch: number}} | null} The annotated release tag or null.
 */
function parseTagRefLine(rawLine) {
  const line = rawLine.trim()

  if (line === "") return null

  const separator = line.indexOf("|")

  // Only annotated tag objects are authoritative; a lightweight tag reports `commit` and is ignored.
  if (line.slice(0, separator) !== "tag") return null

  const tag = line.slice(separator + 1)
  const version = parseReleaseTag(tag)

  return version === null ? null : {tag, version}
}

/**
 * Finds the highest exact annotated `vX.Y.Z` release tag, ignoring lightweight and malformed tags.
 * @returns {{tag: string, version: {major: number, minor: number, patch: number}} | null} The latest annotated release tag or null.
 */
function latestAnnotatedReleaseTag() {
  const tags = annotatedReleaseTags()

  if (tags.length === 0) return null

  return tags.reduce((highest, candidate) => (compareVersions(candidate.version, highest.version) > 0 ? candidate : highest))
}

/**
 * Derives the next patch version from a parsed latest release version.
 * @param {{major: number, minor: number, patch: number}} latest The latest released version.
 * @returns {string} The next patch version in `X.Y.Z` form.
 */
function deriveNextPatchVersion(latest) {
  const nextPatch = latest.patch + 1

  if (!Number.isSafeInteger(nextPatch)) {
    throw new Error(
      `release-patch: the latest release tag v${versionString(latest)} has a patch ` +
      "component at the safe integer limit and cannot be incremented; bump the minor or major version manually."
    )
  }

  return `${latest.major}.${latest.minor}.${nextPatch}`
}

/**
 * Establishes whether the exact `<package>@<version>` is already published before any release
 * mutation runs. The package name comes from untrusted manifest metadata, so the registry is queried
 * with explicit arguments (never a shell). Only npm's stable E404/not-found result is treated as
 * "available"; a network, auth or any other lookup failure leaves the duplicate status unknown, so
 * the release is blocked rather than risking an overwrite or a race.
 * @param {string} packageName The package name from the validated, synced manifest.
 * @param {string} version The exact version about to be released.
 */
function ensureVersionAvailable(packageName, version) {
  const spec = `${packageName}@${version}`

  // A non-empty version response means the exact release already exists on the registry.
  if (lookupPublishedVersion(spec).trim() !== "") {
    throw new Error(
      `release-patch: ${spec} is already published to npm; refusing to overwrite an existing release. ` +
      "The Git tag source of truth is behind the registry — investigate the duplicate before releasing."
    )
  }
}

/**
 * Looks up an exact `<package>@<version>` on the registry, returning its version string (empty when
 * unpublished). Only an unambiguous npm E404 means available; any other lookup failure is fatal.
 * @param {string} spec The exact `<package>@<version>` spec to query.
 * @returns {string} The published version, or an empty string when the exact version is not published.
 */
function lookupPublishedVersion(spec) {
  try {
    return execFileSync("npm", ["view", spec, "version"], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]})
  } catch (error) {
    const output = registryLookupOutput(error)

    // A clean E404 (and nothing else) is the only failure that safely means the version is available.
    if (isRegistryNotFound(output)) return ""

    throw new Error(
      `release-patch: could not determine whether ${spec} is already published; the registry lookup failed for a ` +
      "reason other than a missing package (network, auth or registry error), so the release is unsafe. " +
      `Resolve the lookup failure and retry.\n${output.trim()}`
    )
  }
}

/**
 * Combines a failed lookup's captured stdout and stderr for classification and diagnostics.
 * @param {unknown} error The error thrown by the registry lookup.
 * @returns {string} The combined captured output.
 */
function registryLookupOutput(error) {
  const failure = /** @type {{stdout?: string, stderr?: string}} */ (error)

  return `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`
}

/**
 * Reports whether a failed registry lookup is unambiguously npm's "package/version not found"
 * result. npm prints one or more `code <CODE>` lines; the version is only safely available when the
 * single reported code is E404. A mixed failure (E404 alongside a network, auth or other code, or a
 * bare "404" with no code) is ambiguous and must block rather than risk an overwrite or a race.
 * @param {string} output The combined lookup output.
 * @returns {boolean} Whether the failure means the version is available to publish.
 */
function isRegistryNotFound(output) {
  const codes = new Set([...output.matchAll(/\bcode\s+(E[A-Z0-9]+)\b/gu)].map((match) => match[1].toUpperCase()))

  return codes.size === 1 && codes.has("E404")
}

/** Installs dependencies for the synced package before release lifecycle scripts can run. */
function installDependencies() {
  if (
    existsSync(resolve(process.cwd(), "package-lock.json")) ||
    existsSync(resolve(process.cwd(), "npm-shrinkwrap.json"))
  ) {
    run("npm install")
  } else {
    run("npm install --no-package-lock")
  }
}

/**
 * Checks whether a package script invokes the package's build script.
 * @param {string | undefined} script The package script command to inspect.
 * @returns {boolean} Whether the script invokes `build` through a package manager.
 */
function scriptRunsBuild(script) {
  return /(?:^|[\s;&|()])(?:npm\s+(?:run(?:-script)?\s+)?|pnpm\s+(?:run\s+)?|yarn\s+(?:run\s+)?)build(?:$|[\s;&|)])/u.test(script ?? "")
}

/**
 * Determines whether release-patch should run its own build command.
 * @param {{scripts?: Record<string, string>}} packageJson The consuming package manifest.
 * @returns {boolean} Whether release-patch should run `npm run build` explicitly.
 */
function shouldRunExplicitBuild(packageJson) {
  return Boolean(packageJson.scripts?.build) && !releaseLifecycleScriptNames.some((scriptName) => {
    return scriptRunsBuild(packageJson.scripts?.[scriptName])
  })
}

/**
 * Runs the pre-push build gate when the package defines a build that no release lifecycle script runs.
 * @param {{scripts?: Record<string, string>}} packageJson The consuming package manifest.
 */
function runExplicitBuildIfNeeded(packageJson) {
  if (shouldRunExplicitBuild(packageJson)) {
    run("npm run build")
  }
}

/**
 * Lists the version manifests that already exist in the working directory. Captured on synced master
 * before install or the version bump can generate new ones, so a freshly created lockfile or
 * manifest can never be swept into the release commit as if it had always belonged there.
 * @returns {string[]} The subset of {@link versionManifestFiles} present right now.
 */
function existingVersionManifestFiles() {
  return versionManifestFiles.filter((file) => existsSync(resolve(process.cwd(), file)))
}

/**
 * Extracts the changed paths from `git status --porcelain` output, taking the destination side of a
 * rename so a moved file is judged by where it landed.
 * @param {string} status The porcelain status output.
 * @returns {string[]} The changed (tracked or non-ignored untracked) paths.
 */
function changedPaths(status) {
  /** @type {string[]} */
  const paths = []

  for (const line of status.split("\n")) {
    if (line.trim() === "") continue

    // Porcelain v1 lines are `XY <path>`; a rename is `XY <old> -> <new>`, and we track the new path.
    const entry = line.slice(3)
    const rename = entry.indexOf(" -> ")

    paths.push(rename >= 0 ? entry.slice(rename + 4) : entry)
  }

  return paths
}

/**
 * Before committing, refuses to continue if the version bump, build or publish dry-run changed
 * anything beyond the version manifests that already existed on synced master. This blocks stray build
 * output, generated files, secrets and — crucially — a newly generated lockfile from ever entering the
 * release commit, tag, push or publish.
 * @param {string[]} existingVersionManifests The version manifests captured on synced master.
 */
function ensureOnlyVersionManifestsChanged(existingVersionManifests) {
  // `git status --porcelain` reports tracked modifications and non-ignored untracked files but omits
  // ignored files, so ordinary ignored build output does not trip this gate while stray files do.
  const status = runCapture("git status --porcelain")
  const stray = changedPaths(status).filter((path) => !existingVersionManifests.includes(path))

  if (stray.length > 0) {
    throw new Error(
      "release-patch: refusing to create the release commit. After the version bump, build and publish dry-run, " +
      `changes appeared outside the version manifests that existed on master (${existingVersionManifests.join(", ")}). ` +
      "Refusing to sweep stray files (build output, generated files, a newly generated lockfile or secrets) into the " +
      `release commit, tag or push. Inspect \`git status\`, then ignore or clean them before releasing:\n${stray.join("\n")}`
    )
  }
}

/**
 * Commits exactly the version manifests that existed on synced master and were bumped. Each file is
 * staged by name — never `git add -A` — so nothing else can slip in, and a manifest generated after
 * the capture (for example a fresh lockfile) is never staged.
 * @param {string[]} existingVersionManifests The version manifests captured on synced master.
 */
function commitVersionFiles(existingVersionManifests) {
  for (const file of existingVersionManifests) {
    run(`git add ${file}`)
  }

  run('git commit -m "chore: bump patch version"')
}

/**
 * After the intended version commit, refuses to tag or push if any tracked or untracked non-ignored
 * change remains in the working tree. A publish dry-run or build lifecycle script can emit generated
 * files or secrets; tagging and pushing with them present would ship an inconsistent release, so this
 * blocks with an actionable error rather than blindly sweeping them into the release.
 */
function ensureNoStrayReleaseChanges() {
  // `git status --porcelain` lists tracked modifications and untracked files but omits ignored files,
  // so ordinary ignored build output does not trip this gate while stray non-ignored files do.
  const status = runCapture("git status --porcelain")

  if (status.trim() !== "") {
    throw new Error(
      "release-patch: the working tree still has changes after committing the version manifests. Refusing to " +
      "tag and push a release with stray files (build output, generated files or secrets) outside the intended " +
      `commit. Inspect \`git status\`, then ignore or clean them before releasing.\n${status.trim()}`
    )
  }
}

/**
 * Runs `npm publish` with both streams captured so npm's own refusal can be classified from its
 * response, replaying everything npm printed so nothing the operator would have seen is hidden.
 * stdin stays inherited so npm can still prompt an interactive operator.
 * @returns {{published: boolean, output: string}} Whether npm accepted the publication, and its output.
 */
function runNpmPublish() {
  const result = spawnSync("npm", ["publish"], {encoding: "utf8", stdio: ["inherit", "pipe", "pipe"]})
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`

  process.stderr.write(output)

  return {published: result.status === 0, output}
}

/**
 * Collects the HTTP statuses npm reported for the publication request itself, from both its `code E4xx`
 * line and its `<status> <reason> - PUT <url>` line.
 * @param {string} output npm's captured publish output.
 * @returns {Set<string>} The reported statuses, as bare numbers.
 */
function npmPublishRefusalStatuses(output) {
  const statuses = new Set()

  for (const match of output.matchAll(/\bcode\s+E(401|403|404)\b/gu)) statuses.add(match[1])
  for (const match of output.matchAll(/\b(401|403|404)\s[^\n]*?-\s*PUT\s\S+/gu)) statuses.add(match[1])

  return statuses
}

/**
 * Turns npm's publication refusal into the diagnosis an operator can act on. A granular access token is
 * accepted by the publish path but refused by npm's account endpoints, so the status says whether the
 * credential was refused outright or simply could not publish this package — and a 404 on the package
 * PUT is read as ambiguous, because the same 404 is what a revoked token answers too.
 * @param {string} packageName The package whose publication was refused.
 * @param {string} output npm's captured publish output.
 * @returns {string} The diagnosis sentence, or an empty string when npm reported no recognisable refusal.
 */
function publishRefusalDiagnosis(packageName, output) {
  const statuses = npmPublishRefusalStatuses(output)

  if (statuses.has("401")) {
    return `npm refused the credentials it was given (401) for ${packageName}: no credential is configured ` +
      `for ${npmPublishRegistry(packageName)}, or the configured token is no longer valid. Configure a ` +
      "credential npm can read — an `_authToken` entry scoped to the publish registry, or NPM_TOKEN."
  }

  if (statuses.has("403")) {
    return `npm refused permission to publish ${packageName} (403): it either received no credential or a ` +
      `credential that may not publish ${packageName}. Check that a credential is configured and that its ` +
      "scope and the package's publish permissions cover this package."
  }

  if (statuses.has("404")) {
    return `npm answered the publication request for ${packageName} with 404. That status is ambiguous: it ` +
      `is what a granular access token whose scope excludes ${packageName} answers, and it is also what a ` +
      "revoked token answers, so the response alone cannot establish the token's scope. Check the token's " +
      "validity and its package scope against the registry."
  }

  return ""
}

/**
 * Publishes after the release refs are public, preserving resume recovery on any registry failure.
 * @param {string} packageName The validated package name.
 * @param {string} version The exact version being released.
 * @param {string} releaseTag The already-pushed annotated release tag.
 */
function publishAndVerify(packageName, version, releaseTag) {
  const publication = runNpmPublish()

  if (!publication.published) {
    throw new Error(
      [
        `release-patch: the release commit and tag ${releaseTag} were pushed to origin, but \`npm publish\` ` +
        `failed, so ${packageName}@${version} is tagged on origin but not on npm.`,
        publishRefusalDiagnosis(packageName, publication.output),
        "After resolving the publish failure, run `release-patch --resume` to publish exactly this tagged " +
        "version; it will not create another commit or tag."
      ].filter((part) => part !== "").join(" ")
    )
  }

  verifyPublished(packageName, version)
}

/**
 * Verifies the exact version is live on the registry. The package name comes from package.json, so it
 * is passed as an argument (never through a shell) to avoid command injection.
 * @param {string} packageName The validated package name.
 * @param {string} version The exact version that should now be published.
 */
function verifyPublished(packageName, version) {
  const spec = `${packageName}@${version}`

  for (let attempt = 1; attempt <= registryVisibilityAttempts; attempt++) {
    if (lookupPublishedVersion(spec).trim() !== "") return
    waitForRegistryVisibility(spec, attempt, registryVisibilityWaitSeconds[attempt - 1])
  }

  throw new Error(
    `release-patch: ${spec} was published but did not become visible on npm after ` +
      `${registryVisibilityAttempts} attempts over ${registryVisibilityWindowSeconds} seconds. The release commit ` +
      "and tag are already on origin; once registry availability is restored, run `release-patch --resume` to " +
      "verify or finish this exact version without creating another release."
  )
}

/**
 * @param {string} spec The published package spec.
 * @param {number} attempt The one-based visibility attempt that just completed.
 * @param {number | undefined} waitSeconds Seconds before the next attempt; absent after the final attempt.
 */
function waitForRegistryVisibility(spec, attempt, waitSeconds) {
  if (waitSeconds === undefined) return

  console.log(
    `release-patch: published ${spec}; waiting for npm registry visibility ` +
      `(attempt ${attempt}/${registryVisibilityAttempts}); retrying in ${waitSeconds} seconds.`
  )
  run(`sleep ${waitSeconds}`)
}

/**
 * Reads the registry's immutable provenance fields for an exact published package version.
 * @param {string} packageName The validated package name.
 * @param {string} version The explicitly requested published baseline.
 * @returns {{version: string, gitHead: string}} Authenticated registry metadata.
 */
function publishedProvenance(packageName, version) {
  const spec = `${packageName}@${version}`
  let metadata

  try {
    metadata = JSON.parse(runCaptureArgs("npm", ["view", spec, "version", "gitHead", "--json"]))
  } catch (error) {
    throw new Error(
      `release-patch: could not authenticate registry metadata for ${spec}; refusing to reconcile an uncertain baseline.`,
      {cause: error}
    )
  }

  ensureExactPublishedProvenance(metadata, version, spec)

  return /** @type {{version: string, gitHead: string}} */ (metadata)
}

/**
 * @param {unknown} metadata Parsed npm metadata.
 * @param {string} version The exact requested version.
 * @param {string} spec Exact package spec for diagnostics.
 */
function ensureExactPublishedProvenance(metadata, version, spec) {
  const candidate = /** @type {{version?: unknown, gitHead?: unknown}} */ (Object(metadata))
  if (candidate.version !== version) throwInvalidPublishedProvenance(spec, version)
  if (typeof candidate.gitHead !== "string") throwInvalidPublishedProvenance(spec, version)
  if (!/^[0-9a-f]{40}$/u.test(candidate.gitHead)) throwInvalidPublishedProvenance(spec, version)
}

/**
 * @param {string} spec Package spec.
 * @param {string} version Expected version.
 * @returns {never} Always throws.
 */
function throwInvalidPublishedProvenance(spec, version) {
  throw new Error(
    `release-patch: registry metadata for ${spec} must unambiguously contain version ${version} and one full ` +
    "40-character lowercase hexadecimal gitHead; refusing to guess or tag."
  )
}

/**
 * Reports whether a Git command exits successfully without exposing expected failure output.
 * @param {string[]} args Git arguments.
 * @returns {boolean} Whether Git exited successfully.
 */
function gitSucceeds(args) {
  try {
    execFileSync("git", args, {stdio: "ignore"})
    return true
  } catch {
    return false
  }
}

/**
 * Proves the registry commit exists on authoritative master history and carries the exact package.
 * @param {string} gitHead The registry commit SHA.
 * @param {string} packageName The expected package identity.
 * @param {string} version The expected package version.
 * @param {string} [historyRef] The exact authoritative history ref or object.
 * @param {string} [historyDescription] Human-readable authoritative history.
 */
function ensureRegistryCommitIdentity(
  gitHead,
  packageName,
  version,
  historyRef = "origin/master",
  historyDescription = "origin/master"
) {
  ensureRegistryCommitExists(gitHead, packageName, version)
  ensureRegistryCommitReachable(gitHead, packageName, version, historyRef, historyDescription)
  ensureHistoricalManifestIdentity(packageJsonAtCommit(gitHead), gitHead, packageName, version)
}

/**
 * @param {string} gitHead Commit SHA.
 * @param {string} packageName Package name.
 * @param {string} version Version.
 */
function ensureRegistryCommitExists(gitHead, packageName, version) {
  let objectType

  try {
    objectType = runCaptureArgs("git", ["cat-file", "-t", gitHead]).trim()
  } catch (error) {
    throw new Error(`release-patch: registry gitHead ${gitHead} for ${packageName}@${version} is missing from this repository after fetching origin.`)
  }

  if (objectType !== "commit") {
    throw new Error(
      `release-patch: registry gitHead ${gitHead} for ${packageName}@${version} names a ${objectType} object, ` +
      "not a commit object; no tag was created."
    )
  }
}

/**
 * @param {string} gitHead Commit SHA.
 * @param {string} packageName Package name.
 * @param {string} version Version.
 * @param {string} historyRef Exact authoritative history ref or object.
 * @param {string} historyDescription Human-readable authoritative history.
 */
function ensureRegistryCommitReachable(gitHead, packageName, version, historyRef, historyDescription) {
  if (!gitSucceeds(["merge-base", "--is-ancestor", gitHead, historyRef])) {
    throw new Error(
      `release-patch: registry gitHead ${gitHead} for ${packageName}@${version} is not an ancestor of ${historyDescription}; ` +
      "it does not belong to the authoritative release history, so no tag was created."
    )
  }
}

/**
 * @param {{name?: string, version?: string}} historicalManifest Historical manifest.
 * @param {string} gitHead Commit SHA.
 * @param {string} packageName Expected package name.
 * @param {string} version Expected version.
 */
function ensureHistoricalManifestIdentity(historicalManifest, gitHead, packageName, version) {
  ensureHistoricalName(historicalManifest, gitHead, packageName)
  ensureHistoricalVersion(historicalManifest, gitHead, version)
}

/**
 * @param {{name?: string}} manifest Manifest.
 * @param {string} gitHead SHA.
 * @param {string} packageName Name.
 */
function ensureHistoricalName(manifest, gitHead, packageName) {
  if (manifest.name !== packageName) {
    throw new Error(
      `release-patch: package.json at registry gitHead ${gitHead} declares name ${manifest.name ?? "unset"}, ` +
      `not the current package identity ${packageName}; no tag was created.`
    )
  }
}

/**
 * @param {{version?: string}} manifest Manifest.
 * @param {string} gitHead SHA.
 * @param {string} version Version.
 */
function ensureHistoricalVersion(manifest, gitHead, version) {
  if (manifest.version !== version) {
    throw new Error(
      `release-patch: package.json at registry gitHead ${gitHead} declares version ${manifest.version ?? "unset"}, ` +
      `not registry version ${version}; no tag was created.`
    )
  }
}

/**
 * @param {string} gitHead The exact commit to inspect.
 * @returns {{name?: string, version?: string}} Its parsed package manifest.
 */
function packageJsonAtCommit(gitHead) {
  try {
    return JSON.parse(runCaptureArgs("git", ["show", `${gitHead}:package.json`]))
  } catch (error) {
    throw new Error(`release-patch: could not read an unambiguous package.json at registry gitHead ${gitHead}; no tag was created.`, {cause: error})
  }
}

/**
 * Creates an absent baseline tag or verifies an exact prior-attempt tag without ever replacing it.
 * @param {string} releaseTag The baseline tag.
 * @param {string} gitHead The authenticated target commit.
 */
function createOrVerifyBaselineTag(releaseTag, gitHead) {
  if (!gitSucceeds(["show-ref", "--verify", "--quiet", `refs/tags/${releaseTag}`])) {
    runArgs("git", ["tag", "-a", releaseTag, gitHead, "-m", releaseTag])
    return
  }

  const type = runCaptureArgs("git", ["cat-file", "-t", releaseTag]).trim()
  const target = runCaptureArgs("git", ["rev-parse", `${releaseTag}^{commit}`]).trim()
  if (type !== "tag" || target !== gitHead) {
    throw new Error(
      `release-patch: tag ${releaseTag} already exists but is not the expected annotated tag on registry gitHead ` +
      `${gitHead}; refusing to move, replace or force-push it.`
    )
  }
}

/**
 * Requires a pristine semver tag namespace, except for the one exact target tag that an interrupted
 * bootstrap may already have created and that later provenance checks must verify byte-for-byte.
 * @param {string} releaseTag The one resumable bootstrap tag.
 */
function ensureBootstrapTagSet(releaseTag) {
  const collisions = semverReleaseTags().filter((tag) => tag !== releaseTag)

  if (collisions.length > 0) {
    throw new Error(
      "release-patch: published-baseline bootstrap requires no existing local or remote semver release tags; " +
      `found ${collisions.join(", ")}. Use ordinary reconciliation once release-tag history exists.`
    )
  }
}

/**
 * Resolves the immutable annotated tag object after creating it or verifying resumable local state.
 * @param {string} releaseTag Baseline tag name.
 * @param {string} gitHead Authenticated historical commit.
 * @returns {string} Annotated tag object SHA.
 */
function bootstrapTagObject(releaseTag, gitHead) {
  createOrVerifyBaselineTag(releaseTag, gitHead)

  return runCaptureArgs("git", ["rev-parse", "--verify", `refs/tags/${releaseTag}^{tag}`]).trim()
}

/**
 * Reads the remote tag object and peeled commit and requires both to match the validated local state.
 * @param {string} releaseTag Baseline tag name.
 * @param {string} tagObject Immutable annotated tag object SHA.
 * @param {string} gitHead Authenticated historical commit SHA.
 * @param {string} originPushUrl Validated sole origin push URL.
 */
function ensureExactRemoteBaselineTag(releaseTag, tagObject, gitHead, originPushUrl) {
  const tagRef = `refs/tags/${releaseTag}`
  const peeledRef = `${tagRef}^{}`
  const output = runCaptureArgs("git", ["ls-remote", "--tags", originPushUrl, tagRef, peeledRef])
  const refs = new Map(output.trim().split("\n").filter(Boolean).map((line) => {
    const [object, ref] = line.trim().split(/\s+/u)

    return [ref, object]
  }))

  if (refs.get(tagRef) !== tagObject || refs.get(peeledRef) !== gitHead) {
    throw new Error(
      `release-patch: origin ${releaseTag} does not resolve to validated annotated tag object ${tagObject} ` +
      `and historical commit ${gitHead}; refusing to continue to GitHub release creation.`
    )
  }
}

/**
 * Pushes only the immutable annotated tag object. A failed command may have reached origin, so the
 * remote is verified before deciding whether the exact invocation needs to be retried.
 * @param {string} releaseTag Baseline tag name.
 * @param {string} tagObject Immutable annotated tag object SHA.
 * @param {string} gitHead Authenticated historical commit SHA.
 * @param {string} originPushUrl Validated sole origin push URL.
 */
function pushBootstrapTag(releaseTag, tagObject, gitHead, originPushUrl) {
  try {
    runArgs("git", ["push", "origin", `${tagObject}:refs/tags/${releaseTag}`])
  } catch (error) {
    try {
      ensureExactRemoteBaselineTag(releaseTag, tagObject, gitHead, originPushUrl)
      return
    } catch {
      throw new Error(
        `release-patch: the ${releaseTag} tag push failed with an uncertain remote outcome. The exact local ` +
        "annotated tag was preserved without force or rewrite; inspect origin, then rerun the exact bootstrap " +
        "invocation to verify and continue safely.",
        {cause: error}
      )
    }
  }

  ensureExactRemoteBaselineTag(releaseTag, tagObject, gitHead, originPushUrl)
}

/**
 * Reports whether a GitHub API failure unambiguously says a release is absent.
 * @param {string} output Captured GitHub CLI failure output.
 * @returns {boolean} Whether the API returned only HTTP 404.
 */
function isGitHubReleaseNotFound(output) {
  const statuses = new Set([...output.matchAll(/\bHTTP\s+(\d{3})\b/gu)].map((match) => match[1]))

  return statuses.size === 1 && statuses.has("404")
}

/** @returns {string} Origin's push URL. */
function originPushUrl() {
  let output

  try {
    output = runCaptureArgs("git", ["remote", "get-url", "--push", "--all", "origin"])
  } catch (error) {
    throw new Error(
      "release-patch: could not read origin's push URL as an unambiguous GitHub repository; no release was created.",
      {cause: error}
    )
  }

  const pushUrls = output.split("\n").map((url) => url.trim()).filter(Boolean)
  if (pushUrls.length !== 1) {
    throw new Error(
      "release-patch: origin must have exactly one non-empty push URL before published-baseline bootstrap; " +
      "no tag or GitHub release was created."
    )
  }

  return pushUrls[0]
}

/**
 * Validates a GitHub origin URL without consulting ambient gh state.
 * @param {string} originUrl Origin's push URL.
 * @returns {string} Exact `owner/repository` identity.
 */
function githubRepositoryFromOriginUrl(originUrl) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(originUrl)
  if (match === null || [match[1], match[2]].includes(".") || [match[1], match[2]].includes("..")) {
    throw new Error(
      "release-patch: origin's push URL must identify one unambiguous GitHub repository; no release was created."
    )
  }

  return `${match[1]}/${match[2]}`
}

/**
 * Reads a GitHub release through exact argv, returning null only for an unambiguous HTTP 404.
 * @param {string} releaseTag Release tag name.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 * @returns {unknown | null} Parsed release metadata, or null when absent.
 */
function githubReleaseMetadata(releaseTag, githubRepository) {
  try {
    const output = runCaptureAllArgs("gh", [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      `repos/${githubRepository}/releases/tags/${releaseTag}`
    ])

    return JSON.parse(output)
  } catch (error) {
    if (isGitHubReleaseNotFound(registryLookupOutput(error))) return null

    throw new Error(
      `release-patch: could not determine whether GitHub release ${releaseTag} exists; refusing to create or ` +
      "overwrite release state while the API result is uncertain.",
      {cause: error}
    )
  }
}

/**
 * Requires the immutable public release shape created by bootstrap.
 * @param {unknown} metadata GitHub API response.
 * @param {string} releaseTag Expected release tag and title.
 */
function ensureExactGitHubRelease(metadata, releaseTag) {
  const candidate = /** @type {{tag_name?: unknown, name?: unknown, draft?: unknown, prerelease?: unknown}} */ (Object(metadata))
  const expectedFields = [
    [candidate.tag_name, releaseTag],
    [candidate.name, releaseTag],
    [candidate.draft, false],
    [candidate.prerelease, false]
  ]

  if (!expectedFields.every(([actual, expected]) => actual === expected)) {
    throw new Error(
      `release-patch: GitHub release ${releaseTag} exists but does not match the required public non-draft, ` +
      "non-prerelease release with the exact tag title; refusing to edit or overwrite it."
    )
  }
}

/**
 * Accepts an existing exact release as completed retry state.
 * @param {string} releaseTag Release tag name.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 * @returns {boolean} Whether an exact release already exists.
 */
function existingGitHubReleaseIsExact(releaseTag, githubRepository) {
  const existing = githubReleaseMetadata(releaseTag, githubRepository)

  if (existing === null) return false
  ensureExactGitHubRelease(existing, releaseTag)

  return true
}

/**
 * Runs GitHub release creation and returns its failure for deterministic post-mutation verification.
 * @param {string[]} args Exact GitHub CLI arguments.
 * @returns {unknown | undefined} Creation failure, if any.
 */
function captureGitHubReleaseCreation(args) {
  try {
    runArgs("gh", args)
    return undefined
  } catch (error) {
    return error
  }
}

/**
 * Verifies the release after a create attempt and reports safe retry instructions when still absent.
 * @param {string} releaseTag Release tag name.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 * @param {unknown} creationError GitHub CLI creation failure.
 */
function recoverGitHubReleaseCreation(releaseTag, githubRepository, creationError) {
  const afterFailure = githubReleaseMetadata(releaseTag, githubRepository)
  if (afterFailure !== null) {
    ensureExactGitHubRelease(afterFailure, releaseTag)
    return
  }

  throw new Error(
    `release-patch: GitHub release creation for ${releaseTag} failed after its exact tag was verified on origin. ` +
    "No release was overwritten; rerun the exact bootstrap invocation to verify or finish this release.",
    {cause: creationError}
  )
}

/**
 * @param {string} releaseTag Release tag name.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 */
function verifyCreatedGitHubRelease(releaseTag, githubRepository) {
  const created = githubReleaseMetadata(releaseTag, githubRepository)
  if (created === null) {
    throw new Error(
      `release-patch: GitHub reported successful creation for ${releaseTag}, but the release is not readable. ` +
      "Rerun the exact bootstrap invocation to verify the immutable result; no overwrite will be attempted."
    )
  }
  ensureExactGitHubRelease(created, releaseTag)
}

/**
 * Creates an absent GitHub release without editing an existing one. A failed create is re-read so an
 * API response lost after a successful mutation remains safely resumable and idempotent.
 * @param {string} packageName Validated package name.
 * @param {string} version Published baseline version.
 * @param {string} releaseTag Release tag name.
 * @param {string} gitHead Authenticated historical commit SHA.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 */
function createOrVerifyGitHubRelease(packageName, version, releaseTag, gitHead, githubRepository) {
  if (existingGitHubReleaseIsExact(releaseTag, githubRepository)) return

  const notes = `Bootstrap published npm baseline ${packageName}@${version} at ${gitHead}.`
  const createArgs = [
    "release",
    "create",
    releaseTag,
    "--repo",
    `github.com/${githubRepository}`,
    "--verify-tag",
    "--title",
    releaseTag,
    "--notes",
    notes
  ]
  const creationError = captureGitHubReleaseCreation(createArgs)

  if (creationError !== undefined) {
    recoverGitHubReleaseCreation(releaseTag, githubRepository, creationError)
    return
  }

  verifyCreatedGitHubRelease(releaseTag, githubRepository)
}

/**
 * Establishes the first historical release tag for an already-published package with no prior
 * semver release history. This mode never publishes npm content or advances master.
 * @param {string} packageName Validated current package name.
 * @param {string} version Exact published baseline version.
 * @param {string} expectedGitHead Operator-reviewed historical commit SHA.
 * @param {string} verifiedMasterHead Exact current master/origin master commit.
 * @param {string} githubRepository Exact `owner/repository` identity derived from origin.
 * @param {string} originPushUrl Validated sole origin push URL.
 */
function runPublishedBaselineBootstrap(
  packageName,
  version,
  expectedGitHead,
  verifiedMasterHead,
  githubRepository,
  originPushUrl
) {
  const releaseTag = `v${version}`

  ensureBootstrapTagSet(releaseTag)
  const {gitHead} = publishedProvenance(packageName, version)
  ensureExpectedGitHead(gitHead, expectedGitHead, packageName, version)
  ensureRegistryCommitIdentity(gitHead, packageName, version, verifiedMasterHead, "verified current master HEAD")

  const tagObject = bootstrapTagObject(releaseTag, gitHead)
  pushBootstrapTag(releaseTag, tagObject, gitHead, originPushUrl)
  createOrVerifyGitHubRelease(packageName, version, releaseTag, gitHead, githubRepository)

  console.log(
    `release-patch: bootstrapped published baseline ${releaseTag} at historical commit ${gitHead}; ` +
    "the exact annotated tag and matching GitHub release are verified, and npm was not published again."
  )
}

/**
 * Reconciles one explicitly named npm-published baseline that is missing its release tag. When the
 * following patch is already published, this records only the authenticated historical baseline;
 * otherwise it uses the unchanged normal release path to cut the first unpublished following patch.
 * @param {{name: string, version?: string, scripts?: Record<string, string>}} packageJson The current validated manifest.
 * @param {string} packageName The current validated package name.
 * @param {string} version The exact already-published baseline version.
 * @param {string} expectedGitHead The operator-reviewed baseline commit SHA.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest The latest release tag.
 */
function runReconciledRelease(packageJson, packageName, version, expectedGitHead, latest) {
  const requestedVersion = /** @type {{major: number, minor: number, patch: number}} */ (parseReleaseTag(`v${version}`))
  ensureReconciliationFollowsLatest(latest, requestedVersion, version)
  ensurePrecedingTagPublished(packageName, requestedVersion)

  const {gitHead} = publishedProvenance(packageName, version)
  ensureExpectedGitHead(gitHead, expectedGitHead, packageName, version)
  ensureRegistryCommitIdentity(gitHead, packageName, version)

  // Classify the following patch before recording even the baseline tag. An ambiguous lookup throws
  // here and fails closed; a published patch makes this a tag-only historical-gap step, while an
  // unambiguous E404 permits the unchanged normal release path after the baseline is recorded.
  const followingVersion = deriveNextPatchVersion(requestedVersion)
  const followingPatchIsPublished = lookupPublishedVersion(`${packageName}@${followingVersion}`).trim() !== ""

  const releaseTag = `v${version}`
  createOrVerifyBaselineTag(releaseTag, gitHead)

  // Publish the authenticated immutable baseline tag by itself. If this non-force push fails, the
  // local exact tag remains for inspection and an idempotent retry; no version commit exists yet.
  runArgs("git", ["push", "origin", releaseTag])
  if (followingPatchIsPublished) {
    console.log(
      `release-patch: reconciled published historical baseline ${releaseTag}; ${packageName}@${followingVersion} is ` +
      "also published, so no release was created. Reconcile that next baseline separately with its own " +
      "operator-reviewed --expected-git-head."
    )
    return
  }

  runNormalRelease(packageJson, packageName, {tag: releaseTag, version: /** @type {{major: number, minor: number, patch: number}} */ (parseReleaseTag(releaseTag))})
}

/**
 * Preserves the normal release invariant that the preceding authoritative tag is already on npm.
 * @param {string} packageName Package name.
 * @param {{major: number, minor: number, patch: number}} requestedVersion Reconciliation version.
 */
function ensurePrecedingTagPublished(packageName, requestedVersion) {
  const precedingVersion = `${requestedVersion.major}.${requestedVersion.minor}.${requestedVersion.patch - 1}`
  const precedingTag = `v${precedingVersion}`
  const annotatedPredecessorExists = annotatedReleaseTags().some(({tag}) => tag === precedingTag)

  if (!annotatedPredecessorExists) throwInvalidReconciliationSequence(versionString(requestedVersion), precedingTag)
  if (lookupPublishedVersion(`${packageName}@${precedingVersion}`).trim() !== "") return
  throw new Error(
    `release-patch: the preceding release tag ${precedingTag} is not published on npm; refusing to reconcile a later ` +
    "baseline that would bypass normal release history."
  )
}

/**
 * Makes the operator-reviewed SHA, not publisher-supplied npm metadata, the provenance trust anchor.
 * @param {string} registryGitHead Registry metadata SHA.
 * @param {string} expectedGitHead Operator-supplied SHA.
 * @param {string} packageName Package name.
 * @param {string} version Package version.
 */
function ensureExpectedGitHead(registryGitHead, expectedGitHead, packageName, version) {
  if (registryGitHead === expectedGitHead) return
  throw new Error(
    `release-patch: registry gitHead ${registryGitHead} for ${packageName}@${version} does not exactly match the ` +
    `operator's expected baseline ${expectedGitHead}; refusing to trust publisher-supplied provenance or create a tag.`
  )
}

/**
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest Latest tag.
 * @param {{major: number, minor: number, patch: number}} requestedVersion Requested parsed version.
 * @param {string} version Requested string version.
 */
function ensureReconciliationFollowsLatest(latest, requestedVersion, version) {
  if (latest === null) throwInvalidReconciliationSequence(version, "none")
  if (compareVersions(latest.version, requestedVersion) === 0) return
  if (deriveNextPatchVersion(latest.version) === version) return
  throwInvalidReconciliationSequence(version, latest.tag)
}

/**
 * @param {string} version Requested version.
 * @param {string} latestTag Latest tag.
 * @returns {never} Always throws.
 */
function throwInvalidReconciliationSequence(version, latestTag) {
  throw new Error(
    `release-patch: --reconcile-published ${version} must be exactly one patch after the latest annotated release ` +
    `tag (${latestTag}); refusing to fill an ambiguous gap or rewrite release history.`
  )
}

/**
 * Runs a normal patch release derived from tags. The latest annotated tag must already be on npm — a
 * tagged-but-unpublished latest tag blocks with instructions to use `--resume` rather than being
 * silently skipped. When the latest tag is published, the next patch is derived and preflighted, then
 * the version is bumped, dry-run-gated, committed, tagged, pushed and published.
 * @param {{version?: string, scripts?: Record<string, string>}} packageJson The validated manifest.
 * @param {string} packageName The validated package name.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest The latest annotated release tag.
 */
function runNormalRelease(packageJson, packageName, latest) {
  if (latest === null) {
    throw new Error(
      "release-patch: could not find a valid vX.Y.Z release tag to derive the next version from. " +
      "For an already-published package with no tags, use --bootstrap-published X.Y.Z --expected-git-head <SHA>. " +
      "For a brand-new package, create an annotated tag matching package.json and HEAD and publish it with " +
      "--resume (for example: git tag -a v0.0.0 -m v0.0.0 && release-patch --resume)."
    )
  }

  const latestVersion = versionString(latest.version)

  // The latest tag is the released baseline; a normal release must never skip it. If it is not on
  // npm, block with instructions rather than derive a next version on top of an unpublished release.
  if (lookupPublishedVersion(`${packageName}@${latestVersion}`).trim() === "") {
    throw new Error(
      `release-patch: the latest release tag ${latest.tag} is not published on npm, so a normal release cannot ` +
      "derive the next version on top of it. Inspect why it is unpublished; if it was tagged but never published, " +
      `run \`release-patch --resume\` to publish exactly ${latest.tag}. Do not run a normal release until it is on npm.`
    )
  }

  const nextVersion = deriveNextPatchVersion(latest.version)
  const releaseTag = `v${nextVersion}`

  // Establish duplicate status for the exact next version before any mutation: only a definitive
  // registry "not found" continues; a duplicate or an uncertain lookup aborts before side effects.
  ensureVersionAvailable(packageName, nextVersion)

  // Capture the version manifests that exist on synced master *before* install or the version bump can
  // generate new ones, and the clean HEAD to roll back to if tag creation later fails. The working
  // tree is clean here (ensureCleanWorkingTree), so these are exactly the committed release inputs.
  const existingVersionManifests = existingVersionManifestFiles()
  const preReleaseHead = runCapture("git rev-parse --verify HEAD").trim()

  prepareLocalRelease(packageJson, nextVersion, releaseTag, existingVersionManifests, preReleaseHead)
  pushPreparedRelease(releaseTag)

  // Once the atomic push succeeds, recovery switches to --resume and local refs must be preserved.
  publishAndVerify(packageName, nextVersion, releaseTag)
}

/**
 * Builds and records the local release state, rolling every failure back before anything is pushed.
 * @param {{scripts?: Record<string, string>}} packageJson Package manifest.
 * @param {string} nextVersion Exact next version.
 * @param {string} releaseTag Exact release tag.
 * @param {string[]} existingVersionManifests Manifests eligible for the release commit.
 * @param {string} preReleaseHead Clean HEAD to restore on failure.
 */
function prepareLocalRelease(packageJson, nextVersion, releaseTag, existingVersionManifests, preReleaseHead) {
  try {
    installDependencies()
    run(`npm version ${nextVersion} --no-git-tag-version`)
    runExplicitBuildIfNeeded(packageJson)
    run("npm publish --dry-run")
    ensureOnlyVersionManifestsChanged(existingVersionManifests)
    commitVersionFiles(existingVersionManifests)
    ensureNoStrayReleaseChanges()
    run(`git tag -a ${releaseTag} -m ${releaseTag}`)
  } catch (error) {
    rollbackLocalReleaseState(releaseTag, preReleaseHead, error)
  }
}

/**
 * Attempts the atomic release push while preserving exact local state on an ambiguous push error.
 * @param {string} releaseTag Exact prepared release tag.
 */
function pushPreparedRelease(releaseTag) {
  try {
    run(`git push --atomic origin master ${releaseTag}`)
  } catch (error) {
    throw new Error(
      `release-patch: the atomic push for ${releaseTag} failed with an ambiguous remote outcome. The exact clean ` +
      "release commit and tag were preserved locally; run `release-patch --resume` to verify or push those same refs " +
      "and finish the release without bumping again.",
      {cause: error}
    )
  }
}

/**
 * Default branch that carries a prepared bump commit: `release/v<version>`.
 * @param {string} releaseTag Exact annotated release tag the prepared commit carries.
 * @returns {string} The default release branch name.
 */
function defaultBumpBranchName(releaseTag) {
  return `release/${releaseTag}`
}

/**
 * Reads exact ref objects from origin without consulting local refs, so a prepared release is judged by
 * what the remote actually carries rather than by a local view that a retry could have changed.
 * @param {string[]} refs The refs to read from origin.
 * @returns {Map<string, string>} Ref name to object SHA.
 */
function remoteRefObjects(refs) {
  const output = runCaptureArgs("git", ["ls-remote", "origin", ...refs])

  /** @type {Map<string, string>} */
  const objects = new Map()

  for (const line of output.trim().split("\n").filter(Boolean)) {
    const [object, ref] = line.trim().split(/\s+/u)

    objects.set(ref, object)
  }

  return objects
}

/**
 * Resolves an annotated tag object and the commit it peels to.
 * @param {string} releaseTag Annotated release tag.
 * @returns {{tagObject: string, tagCommit: string}} The immutable annotated tag object and its commit.
 */
function annotatedTagObjects(releaseTag) {
  const tagObject = runCaptureArgs("git", ["rev-parse", "--verify", `refs/tags/${releaseTag}^{tag}`]).trim()

  return {tagObject, tagCommit: runCaptureArgs("git", ["rev-parse", "--verify", `${tagObject}^{commit}`]).trim()}
}

/**
 * Refuses a prepared bump whose origin branch already carries different source. Only an absent branch,
 * or one already exactly at the prepared commit, may continue, so a retry never moves or force-updates
 * a ref that another release owns.
 * @param {string} branch Prepared release branch.
 * @param {string} releaseCommit Prepared release commit SHA.
 */
function ensureRemoteBumpBranchIsAbsentOrExact(branch, releaseCommit) {
  const remoteHead = remoteRefObjects([`refs/heads/${branch}`]).get(`refs/heads/${branch}`)

  if (remoteHead === undefined || remoteHead === releaseCommit) return

  throw new Error(
    `release-patch: origin branch ${branch} already carries ${remoteHead}, not the prepared release commit ` +
    `${releaseCommit}; refusing to move or force-update it. Nothing was prepared or published.`
  )
}

/**
 * Reports whether origin carries exactly the given branch head and the exact annotated tag object and
 * its peeled commit. Every read comes from the remote, never from local refs.
 * @param {string} branch Release branch.
 * @param {string} releaseTag Annotated release tag.
 * @param {string} tagObject Immutable annotated tag object SHA.
 * @param {string} tagCommit Commit the annotated tag peels to.
 * @returns {boolean} Whether origin carries that exact state.
 */
function exactRemoteBumpStateIsOnOrigin(branch, releaseTag, tagObject, tagCommit) {
  const tagRef = `refs/tags/${releaseTag}`
  const branchRef = `refs/heads/${branch}`
  const remote = remoteRefObjects([branchRef, tagRef, `${tagRef}^{}`])

  return remote.get(branchRef) === tagCommit && remote.get(tagRef) === tagObject && remote.get(`${tagRef}^{}`) === tagCommit
}

/**
 * Requires origin to carry exactly the prepared branch head and the exact annotated tag object and its
 * peeled commit.
 * @param {string} branch Prepared release branch.
 * @param {string} releaseTag Prepared annotated release tag.
 * @param {string} tagObject Immutable annotated tag object SHA.
 * @param {string} tagCommit Commit the annotated tag peels to.
 */
function ensureExactRemoteBumpState(branch, releaseTag, tagObject, tagCommit) {
  if (exactRemoteBumpStateIsOnOrigin(branch, releaseTag, tagObject, tagCommit)) return

  throw new Error(
    `release-patch: origin does not carry branch ${branch} at ${tagCommit} with annotated tag object ${tagObject} ` +
    `peeling to ${tagCommit}; the prepared release state on origin is uncertain.`
  )
}

/**
 * Pushes the prepared commit and its annotated tag atomically to the release branch and the tag ref. The
 * default branch is never a push target, so a protected default branch cannot refuse the release and the
 * candidate cannot reach origin outside its pull request. A failed command may still have reached origin,
 * so the remote is read back before deciding whether the same invocation is safely retryable.
 * @param {string} branch Prepared release branch.
 * @param {string} releaseCommit Prepared release commit SHA.
 * @param {string} releaseTag Prepared annotated release tag.
 * @param {string} tagObject Immutable annotated tag object SHA.
 */
function pushPreparedBumpBranch(branch, releaseCommit, releaseTag, tagObject) {
  try {
    runArgs("git", [
      "push",
      "--atomic",
      "origin",
      `${releaseCommit}:refs/heads/${branch}`,
      `${tagObject}:refs/tags/${releaseTag}`
    ])
  } catch (error) {
    try {
      ensureExactRemoteBumpState(branch, releaseTag, tagObject, releaseCommit)
      return
    } catch {
      throw new Error(
        `release-patch: the atomic push of branch ${branch} and tag ${releaseTag} failed with an uncertain remote ` +
        "outcome. The exact prepared commit and annotated tag were preserved without force, and nothing was " +
        "published. Inspect origin, then rerun the same `release-patch --bump-branch` invocation to verify.",
        {cause: error}
      )
    }
  }

  ensureExactRemoteBumpState(branch, releaseTag, tagObject, releaseCommit)
}

/**
 * Verifies an already-prepared bump without mutating anything. A tagged-but-unpublished candidate is only
 * finishable through its pull request: when its commit already belongs to origin master history the pull
 * request has merged and the finish step is `--resume`; otherwise origin must carry the exact branch and
 * tag this invocation prepared, and any disagreement fails closed instead of guessing a source.
 * @param {string} packageName Validated package name.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}}} latest Prepared release tag.
 * @param {string} branch Release branch carrying the prepared tag.
 */
function ensurePreparedBumpBranchState(packageName, latest, branch) {
  const version = versionString(latest.version)
  const {tagObject, tagCommit} = annotatedTagObjects(latest.tag)

  ensureBumpCandidateIsUnmerged(packageName, version, latest.tag, tagCommit)

  if (exactRemoteBumpStateIsOnOrigin(branch, latest.tag, tagObject, tagCommit)) {
    console.log(
      `release-patch: ${latest.tag} is already prepared on origin branch ${branch} at ${tagCommit}; nothing was ` +
      "prepared, pushed or published. Merge the bump pull request, then run `release-patch --resume` to publish " +
      "exactly this tagged source."
    )

    return
  }

  throw new Error(
    `release-patch: ${packageName}@${version} is not published, and origin does not carry annotated ${latest.tag} ` +
    `on branch ${branch} at the exact tagged commit ${tagCommit}. Refusing to guess which source this release belongs ` +
    "to; nothing was prepared or published."
  )
}

/**
 * Refuses a candidate whose tagged commit already belongs to origin master history. That pull request has
 * merged, so the only correct finish step is the exact-state recovery path — preparing again would race a
 * release that is already in the default branch.
 * @param {string} packageName Validated package name.
 * @param {string} version Candidate version.
 * @param {string} releaseTag Candidate annotated release tag.
 * @param {string} tagCommit Commit the annotated tag peels to.
 */
function ensureBumpCandidateIsUnmerged(packageName, version, releaseTag, tagCommit) {
  if (!gitSucceeds(["merge-base", "--is-ancestor", tagCommit, "origin/master"])) return

  throw new Error(
    `release-patch: ${packageName}@${version} is not published and ${releaseTag} commit ${tagCommit} is already an ` +
    "ancestor of origin/master, so its bump pull request has merged. Run `release-patch --resume` to publish " +
    `exactly ${releaseTag}; --bump-branch never publishes a release whose source is not merged through its pull request.`
  )
}

/**
 * Prepares the version-bump artifact with the unchanged release gates, then records it on a release branch
 * instead of the default branch and publishes nothing. Local master returns to the exact commit it held
 * before the bump, because the prepared commit reaches the default branch only through its pull request.
 * @param {{name: string, version?: string, scripts?: Record<string, string>}} packageJson The validated manifest.
 * @param {string} packageName The validated package name.
 * @param {string} nextVersion Exact derived version for this candidate.
 * @param {string | undefined} requestedBranch Branch supplied on the CLI, or undefined for the default.
 */
function runBumpBranchRelease(packageJson, packageName, nextVersion, requestedBranch) {
  const releaseTag = `v${nextVersion}`
  const branch = requestedBranch ?? defaultBumpBranchName(releaseTag)

  ensureVersionAvailable(packageName, nextVersion)

  const existingVersionManifests = existingVersionManifestFiles()
  const preReleaseHead = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()

  prepareLocalRelease(packageJson, nextVersion, releaseTag, existingVersionManifests, preReleaseHead)

  const releaseCommit = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()
  const {tagObject} = annotatedTagObjects(releaseTag)

  ensureRemoteBumpBranchIsAbsentOrExact(branch, releaseCommit)
  runArgs("git", ["branch", branch, releaseCommit])
  pushPreparedBumpBranch(branch, releaseCommit, releaseTag, tagObject)
  runArgs("git", ["reset", "--hard", preReleaseHead])

  console.log(
    `release-patch: prepared ${releaseTag} on origin branch ${branch} at ${releaseCommit} with annotated tag ` +
    `${releaseTag}. The default branch was not pushed and nothing was published. Open a pull request from ${branch} ` +
    "to master, merge it with a merge commit so the tagged commit stays in master history, then run " +
    "`release-patch --resume` to publish exactly this tagged source."
  )
}

/**
 * Restores the exact clean pre-release checkout after any failure before the atomic release push.
 * Since the tree was proven clean beforehand, `git clean -fd` removes only non-ignored files emitted
 * by this attempt; ignored dependency/build output is harmless to the clean-tree preflight.
 * @param {string} releaseTag The not-remotely-pushed release tag, if it was created.
 * @param {string} preReleaseHead The clean synced HEAD before local release work.
 * @param {unknown} releaseError The original failure.
 * @returns {never} Always throws after rollback.
 */
function rollbackLocalReleaseState(releaseTag, preReleaseHead, releaseError) {
  try {
    if (gitSucceeds(["show-ref", "--verify", "--quiet", `refs/tags/${releaseTag}`])) {
      run(`git tag -d ${releaseTag}`)
    }
    run(`git reset --hard ${preReleaseHead}`)
    run("git clean -fd")
  } catch (rollbackError) {
    throw new Error(
      `release-patch: the release failed before its atomic push, and automatic cleanup also failed. No release refs ` +
      "were intentionally pushed or published. Resolve the reported Git cleanup failure before retrying the same command.",
      {cause: rollbackError}
    )
  }

  throw new Error(
    `release-patch: the release failed before its atomic push. Local version changes, release commit, tag and ` +
    `non-ignored generated files were rolled back to ${preReleaseHead}; rerun the exact same release-patch command ` +
    `after resolving the original failure. Original failure: ${errorMessage(releaseError)}`,
    {cause: releaseError}
  )
}

/**
 * @param {unknown} error Failure value.
 * @returns {string} Its diagnostic text.
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Captures the exact caller checkout so resume can temporarily sync master and always return to the
 * original branch (or detached commit) without involving the caller's files in publish lifecycle work.
 * @returns {{branch: string | null, head: string}} The caller checkout identity.
 */
function captureCallerCheckout() {
  const head = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()

  try {
    const branch = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim()

    return {branch, head}
  } catch {
    return {branch: null, head}
  }
}

/**
 * Restores the caller's original branch or detached commit after resume work finishes.
 * @param {{branch: string | null, head: string}} callerCheckout The captured caller checkout.
 */
function restoreCallerCheckout(callerCheckout) {
  if (callerCheckout.branch === null) {
    runArgs("git", ["checkout", "--detach", callerCheckout.head])
  } else {
    runArgs("git", ["checkout", callerCheckout.branch])
  }
}

/**
 * Resolves the annotated tag object once, derives its commit from that immutable object, and requires
 * the commit to belong to the exact synced master history that resume will push.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest Latest annotated tag.
 * @param {string} masterCommit Exact synced master commit SHA.
 * @returns {{tagCommit: string, tagObject: string}} The immutable annotated tag object and its commit.
 */
function resumeTagObjectsOnCurrentMaster(latest, masterCommit) {
  if (latest === null) {
    throw new Error(
      "release-patch: --resume needs an existing annotated vX.Y.Z release tag to publish, but none was found. " +
      "Create one matching package.json and HEAD first (for example: git tag -a v0.0.0 -m v0.0.0)."
    )
  }

  const tagObject = runCaptureArgs("git", ["rev-parse", "--verify", `refs/tags/${latest.tag}^{tag}`]).trim()
  const tagCommit = runCaptureArgs("git", ["rev-parse", "--verify", `${tagObject}^{commit}`]).trim()
  if (!gitSucceeds(["merge-base", "--is-ancestor", tagCommit, masterCommit])) {
    throw new Error(
      `release-patch: --resume cannot publish ${latest.tag} because its commit ${tagCommit} is not an ancestor of ` +
      "current master; refusing to publish a release outside authoritative master history."
    )
  }

  return {tagCommit, tagObject}
}

/**
 * Preserves the existing master-manifest trust boundary before switching to the exact tagged tree.
 * @param {{name: string, version?: string}} masterPackageJson Validated synced-master manifest.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}}} latest Latest annotated tag.
 */
function ensureResumeMasterMetadata(masterPackageJson, latest) {
  const version = versionString(latest.version)
  if (masterPackageJson.version !== version) {
    throw new Error(
      `release-patch: --resume requires current master package.json version (${masterPackageJson.version ?? "unset"}) ` +
      `to exactly match the tag ${latest.tag}; refusing to recover a different release identity.`
    )
  }
}

/**
 * Requires the tagged manifest to retain the package identity validated on synced master.
 * @param {string} masterPackageName Package name from synced master.
 * @param {string} taggedPackageName Package name from the exact tagged tree.
 * @param {string} releaseTag Resume tag.
 */
function ensureResumePackageName(masterPackageName, taggedPackageName, releaseTag) {
  if (taggedPackageName !== masterPackageName) {
    throw new Error(
      `release-patch: package.json at ${releaseTag} declares name ${taggedPackageName}, not current master package ` +
      `${masterPackageName}; refusing to publish a different package identity.`
    )
  }
}

/** @typedef {{callerDirectory: string, callerCheckout: {branch: string | null, head: string}, temporaryRoot?: string, taggedWorktree?: string}} ResumeContext */
/** @typedef {{tag: string, version: {major: number, minor: number, patch: number}, tagCommit: string, tagObject: string}} GateCandidate */
/** @typedef {{pushDefaultBranch: boolean, candidate?: GateCandidate}} FinishOptions */
/** @typedef {"SIGINT" | "SIGTERM"} ResumeTerminationSignal */
/** @typedef {{pendingSignal?: ResumeTerminationSignal, sigintHandler: () => void, sigtermHandler: () => void}} ResumeSignalDeferral */

/**
 * Records only the first termination signal so cleanup cannot be interrupted by repeated signals.
 * @param {ResumeSignalDeferral} deferral Active signal deferral.
 * @param {ResumeTerminationSignal} signal Delivered signal.
 */
function recordResumeTerminationSignal(deferral, signal) {
  if (deferral.pendingSignal === undefined) deferral.pendingSignal = signal
}

/**
 * Defers SIGINT/SIGTERM default termination for the isolated resume transaction. Node can deliver a
 * signal only after a synchronous child command returns, so handlers remain installed through the
 * complete cleanup path rather than being removed as soon as release work stops.
 * @returns {ResumeSignalDeferral} Signal state and exact installed handlers.
 */
function deferResumeTerminationSignals() {
  /** @type {ResumeSignalDeferral} */
  const deferral = {
    sigintHandler: () => recordResumeTerminationSignal(deferral, "SIGINT"),
    sigtermHandler: () => recordResumeTerminationSignal(deferral, "SIGTERM")
  }

  process.on("SIGINT", deferral.sigintHandler)
  process.on("SIGTERM", deferral.sigtermHandler)

  return deferral
}

/**
 * Restores default signal handling after cleanup, then re-delivers the first deferred signal to self.
 * Scheduling this on the next event-loop turn lets queued signals reach their handlers after the
 * synchronous resume stack unwinds and lets unexpected errors reach the top-level diagnostic first.
 * @param {ResumeSignalDeferral} deferral Completed resume signal deferral.
 */
function finishResumeSignalDeferral(deferral) {
  setImmediate(() => {
    process.off("SIGINT", deferral.sigintHandler)
    process.off("SIGTERM", deferral.sigtermHandler)

    if (deferral.pendingSignal !== undefined) process.kill(process.pid, deferral.pendingSignal)
  })
}

/**
 * Runs a cleanup action while retaining its failure so every restoration step can still be attempted.
 * @param {() => void} action Cleanup action.
 * @param {unknown[]} failures Collected cleanup failures.
 */
function attemptResumeCleanup(action, failures) {
  try {
    action()
  } catch (error) {
    failures.push(error)
  }
}

/**
 * Removes the registered tagged worktree when resume created one.
 * @param {ResumeContext} context Resume paths and caller identity.
 * @param {unknown[]} failures Collected cleanup failures.
 */
function removeTaggedWorktree(context, failures) {
  if (context.taggedWorktree === undefined) return
  attemptResumeCleanup(() => runArgs("git", ["worktree", "remove", "--force", /** @type {string} */ (context.taggedWorktree)]), failures)
}

/**
 * Removes only the temporary directory owned by this resume attempt.
 * @param {ResumeContext} context Resume paths and caller identity.
 * @param {unknown[]} failures Collected cleanup failures.
 */
function removeResumeTemporaryRoot(context, failures) {
  if (context.temporaryRoot === undefined) return
  attemptResumeCleanup(() => rmSync(/** @type {string} */ (context.temporaryRoot), {force: true, recursive: true}), failures)
}

/**
 * Removes the isolated tagged worktree and restores the caller checkout, attempting every cleanup
 * step even when an earlier one fails.
 * @param {ResumeContext} context Resume paths and caller identity.
 * @returns {Error | undefined} Aggregated cleanup failure, if any.
 */
function cleanupResumeWorktree(context) {
  /** @type {unknown[]} */
  const failures = []

  attemptResumeCleanup(() => process.chdir(context.callerDirectory), failures)
  removeTaggedWorktree(context, failures)
  removeResumeTemporaryRoot(context, failures)
  attemptResumeCleanup(() => restoreCallerCheckout(context.callerCheckout), failures)

  return failures.length === 0 ? undefined : new AggregateError(
    failures,
    "release-patch: could not fully remove the resume worktree and restore the caller checkout."
  )
}

/**
 * Runs an action and returns its failure instead of throwing so cleanup can run first.
 * @param {() => void} action Resume action.
 * @returns {unknown | undefined} The action failure.
 */
function captureResumeError(action) {
  try {
    action()
    return undefined
  } catch (error) {
    return error
  }
}

/**
 * Syncs and validates master, then runs the existing resume transaction inside the exact tag.
 * @param {ResumeContext} context Mutable resume paths and caller identity.
 * @param {FinishOptions} options Finish controls.
 */
function runIsolatedResume(context, options) {
  ensureLatestMaster()
  const masterCommit = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()
  const masterPackageJson = readValidatedPackageJson()
  ensureNpmAuth(masterPackageJson.name)
  fetchTags()

  if (options.candidate !== undefined) ensureGatedCandidateStillBound(options.candidate, "the finish worktree boundary")

  const latest = latestAnnotatedReleaseTag()
  const {tagCommit, tagObject} = resumeTagObjectsOnCurrentMaster(latest, masterCommit)
  const release = {
    .../** @type {{tag: string, version: {major: number, minor: number, patch: number}}} */ (latest),
    masterCommit,
    tagCommit,
    tagObject
  }
  ensureResumeMasterMetadata(masterPackageJson, release)

  context.temporaryRoot = mkdtempSync(join(tmpdir(), "release-patch-resume-"))
  const worktreePath = join(context.temporaryRoot, "tagged")
  runArgs("git", ["worktree", "add", "--detach", worktreePath, tagCommit])
  context.taggedWorktree = worktreePath
  process.chdir(worktreePath)

  const taggedPackageJson = readValidatedPackageJson()
  ensureResumePackageName(masterPackageJson.name, taggedPackageJson.name, release.tag)
  runResume(taggedPackageJson, taggedPackageJson.name, release, options)
}

/**
 * Surfaces cleanup failures without losing the original resume diagnostic.
 * @param {unknown | undefined} resumeError Original resume failure.
 * @param {Error | undefined} cleanupError Cleanup failure.
 */
function finishResume(resumeError, cleanupError) {
  if (cleanupError !== undefined) {
    throw new Error(
      `release-patch: resume cleanup failed after ${resumeError === undefined ? "the release completed" : `the release failed: ${errorMessage(resumeError)}`}.`,
      {cause: cleanupError}
    )
  }
  if (resumeError !== undefined) throw resumeError
}

/**
 * Runs resume from an isolated detached worktree at the exact release tag, then restores the caller
 * checkout on both success and failure. Master remains the ref pushed atomically with the tag unless the
 * caller's finish options say the default branch was advanced by a pull request merge instead.
 * @param {FinishOptions} options Finish controls.
 */
function runResumeMode(options) {
  /** @type {ResumeContext} */
  const context = {callerDirectory: process.cwd(), callerCheckout: captureCallerCheckout()}
  const signalDeferral = deferResumeTerminationSignals()

  try {
    const resumeError = captureResumeError(() => runIsolatedResume(context, options))
    const cleanupError = cleanupResumeWorktree(context)

    finishResume(resumeError, cleanupError)
  } finally {
    finishResumeSignalDeferral(signalDeferral)
  }
}

/**
 * Resumes a tagged-but-unpublished release from an isolated worktree whose HEAD is the exact existing
 * annotated tag and whose package.json version matches it. It never bumps, commits or tags.
 * Already-published tags make resume a verified no-op; otherwise the dependency, build and dry-run
 * gates run, the validated refs are pushed when the finish step owns the default branch, and the exact
 * tagged version is published and verified.
 * @param {{version?: string, scripts?: Record<string, string>}} packageJson The validated manifest.
 * @param {string} packageName The validated package name.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}, masterCommit: string, tagCommit: string, tagObject: string} | null} latest The validated immutable resume objects.
 * @param {FinishOptions} options Finish controls.
 */
function runResume(packageJson, packageName, latest, options) {
  if (latest === null) {
    throw new Error(
      "release-patch: --resume needs an existing annotated vX.Y.Z release tag to publish, but none was found. " +
      "Create one matching package.json and HEAD first (for example: git tag -a v0.0.0 -m v0.0.0)."
    )
  }

  const version = versionString(latest.version)
  const releaseTag = latest.tag

  ensureResumeMatchesTaggedCommit(packageJson, releaseTag, version, latest.tagCommit)

  // If the exact version is already on npm, resume is a verified no-op: make sure origin has the
  // refs (a no-op when already pushed) and confirm the published version, without republishing.
  if (lookupPublishedVersion(`${packageName}@${version}`).trim() !== "") {
    ensureResumeTreeMatchesTag(releaseTag, latest.tagCommit)
    pushExactFinishRefs(latest, options)
    verifyPublished(packageName, version)

    return
  }

  installDependencies()
  runExplicitBuildIfNeeded(packageJson)
  run("npm publish --dry-run")

  // Install, build and the dry-run can regenerate a lockfile or emit tracked/non-ignored files. Before
  // pushing or publishing, require the tree to still exactly match the tagged commit so resume can
  // never ship a tree the tag does not record.
  ensureResumeTreeMatchesTag(releaseTag, latest.tagCommit)

  pushExactFinishRefs(latest, options)
  ensureResumeTreeMatchesTag(releaseTag, latest.tagCommit)

  if (options.candidate !== undefined) ensureGatedCandidateStillBound(options.candidate, "the publication boundary")

  publishAndVerify(packageName, version, releaseTag)
}

/**
 * Pushes the validated objects when the finish step owns the default branch, and skips the push when the
 * default branch was advanced by the pull request merge instead. Object IDs as refspec sources still
 * prevent concurrent local movement from changing what is sent.
 * @param {{tag: string, masterCommit: string, tagObject: string}} release Validated immutable refs.
 * @param {FinishOptions} options Finish controls.
 */
function pushExactFinishRefs(release, options) {
  if (!options.pushDefaultBranch) return

  pushExactResumeRefs(release)
}

/**
 * Refuses to push or publish unless both HEAD and the non-ignored working tree still match the exact
 * tagged commit validated before lifecycle gates ran.
 * @param {string} releaseTag The tag being resumed (`v<version>`).
 * @param {string} tagCommit The immutable tagged commit validated for this resume.
 */
function ensureResumeTreeMatchesTag(releaseTag, tagCommit) {
  const headCommit = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()
  if (headCommit !== tagCommit) {
    throw new Error(
      `release-patch: resume worktree HEAD is ${headCommit}, not the exact validated commit ${tagCommit} tagged ` +
      `${releaseTag}; refusing to push or publish after the detached worktree moved.`
    )
  }

  const status = runCapture("git status --porcelain")

  if (status.trim() !== "") {
    throw new Error(
      `release-patch: after installing dependencies, building and running the publish dry-run, the working tree no ` +
      `longer matches the commit tagged ${releaseTag}. Refusing to push or publish a tree that differs from the tag. ` +
      "Install, the build or the dry-run modified tracked files or created non-ignored files; investigate and clean " +
      `these changes (or fix the tag) before resuming:\n${status.trim()}`
    )
  }
}

/**
 * Atomically and non-force pushes the exact validated objects to their intended remote refs. Object
 * IDs as refspec sources prevent concurrent local master or tag movement from changing what is sent;
 * ordinary non-force receive checks still reject a conflicting remote branch or tag update.
 * @param {{tag: string, masterCommit: string, tagObject: string}} release Validated immutable refs.
 */
function pushExactResumeRefs(release) {
  runArgs("git", [
    "push",
    "--atomic",
    "origin",
    `${release.masterCommit}:refs/heads/master`,
    `${release.tagObject}:refs/tags/${release.tag}`
  ])
}

/**
 * Refuses a resume unless the isolated worktree HEAD and its package.json match the exact tag, so
 * resume can never publish a tree the tag does not record.
 * @param {{version?: string}} packageJson The validated manifest.
 * @param {string} releaseTag The tag to resume (`v<version>`).
 * @param {string} version The exact version the tag names.
 * @param {string} tagCommit The immutable tag commit validated before creating the worktree.
 */
function ensureResumeMatchesTaggedCommit(packageJson, releaseTag, version, tagCommit) {
  const headCommit = runCaptureArgs("git", ["rev-parse", "--verify", "HEAD"]).trim()

  if (tagCommit !== headCommit) {
    throw new Error(
      `release-patch: --resume isolated ${releaseTag} at ${tagCommit}, but its worktree HEAD is ${headCommit}; ` +
      "refusing to publish a tree that is not the exact tagged commit."
    )
  }

  if (packageJson.version !== version) {
    throw new Error(
      `release-patch: --resume requires package.json version (${packageJson.version ?? "unset"}) to exactly match ` +
      `the tag ${releaseTag}. Resume does not bump or commit — align package.json with the tag before resuming.`
    )
  }
}

/**
 * Runs the strict published-baseline bootstrap after the shared clean-tree preflight.
 * @param {string} version Explicit published version.
 * @param {string} expectedGitHead Operator-reviewed historical commit.
 */
function runBootstrapMode(version, expectedGitHead) {
  const verifiedMasterHead = ensureBootstrapMasterCheckout()
  const packageJson = readValidatedPackageJson()
  const pushUrl = originPushUrl()
  const githubRepository = githubRepositoryFromOriginUrl(pushUrl)

  ensureNpmAuth(packageJson.name)
  // Keep all local tags and fetch every remote tag: bootstrap must reject an existing semver tag,
  // never prune it away. The exact requested tag is accepted only as validated retry state.
  fetchTags()
  runPublishedBaselineBootstrap(packageJson.name, version, expectedGitHead, verifiedMasterHead, githubRepository, pushUrl)
}

/**
 * Runs normal, reconciliation or protected-default-branch behavior without changing the established state
 * machine. The protected mode prepares a candidate on a release branch and never publishes it, because a
 * protected default branch can only be advanced through a pull request.
 * @param {string | undefined} reconcilePublished Explicit published reconciliation version.
 * @param {string | undefined} expectedGitHead Operator-reviewed historical commit.
 * @param {boolean | undefined} bumpBranch Whether this invocation prepares a release branch instead of the default branch.
 * @param {string | undefined} requestedBranch Branch supplied on the CLI.
 */
function runTagDerivedMode(reconcilePublished, expectedGitHead, bumpBranch, requestedBranch) {
  // Sync to the authoritative master before reading anything to publish, so the manifest we validate
  // and release is the fast-forwarded master, never stale feature-branch metadata carried across the sync.
  ensureLatestMaster()

  const packageJson = readValidatedPackageJson()
  const packageName = packageJson.name

  ensureNpmAuth(packageName)
  // Git tags are the source of truth. Normal and reconciliation releases derive from origin's
  // authoritative tag set, pruning local-only or stale tags and force-updating changed ones first.
  fetchOriginAuthoritativeTags()
  const latest = latestAnnotatedReleaseTag()

  if (reconcilePublished !== undefined) {
    runReconciledRelease(packageJson, packageName, reconcilePublished, /** @type {string} */ (expectedGitHead), latest)
    return
  }

  if (bumpBranch) {
    runBumpBranchMode(packageJson, packageName, latest, requestedBranch)
    return
  }

  runNormalRelease(packageJson, packageName, latest)
}

/**
 * Runs the protected-default-branch bump. When the latest annotated tag is published, the next patch is
 * preflighted and prepared on its release branch. When it is not, that tag is the candidate an earlier
 * invocation prepared, so the run verifies origin's exact branch and tag state instead of deriving a
 * different version — a rerun is idempotent and never publishes an unmerged candidate.
 * @param {{name: string, version?: string, scripts?: Record<string, string>}} packageJson The validated manifest.
 * @param {string} packageName The validated package name.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest The latest annotated release tag.
 * @param {string | undefined} requestedBranch Branch supplied on the CLI.
 */
function runBumpBranchMode(packageJson, packageName, latest, requestedBranch) {
  if (latest === null) {
    throw new Error(
      "release-patch: --bump-branch could not find a valid annotated vX.Y.Z release tag to derive the next version " +
      "from. For an already-published package with no tags, use --bootstrap-published X.Y.Z --expected-git-head <SHA>. " +
      "For a brand-new package, create an annotated tag matching package.json and HEAD and publish it with --resume."
    )
  }

  const latestVersion = versionString(latest.version)

  if (lookupPublishedVersion(`${packageName}@${latestVersion}`).trim() === "") {
    ensurePreparedBumpBranchState(packageName, latest, requestedBranch ?? defaultBumpBranchName(latest.tag))

    return
  }

  runBumpBranchRelease(packageJson, packageName, deriveNextPatchVersion(latest.version), requestedBranch)
}

/**
 * Runs the retirement from the same authoritative preamble every other tag-derived mode uses: master synced,
 * manifest validated, origin's tag set authoritative. A retirement decided from a local-only or stale tag
 * would name the wrong candidate.
 * @param {number} prNumber The candidate's own bump pull request.
 * @param {string | undefined} requestedBranch Branch for the fresh candidate.
 */
async function runRetirementMode(prNumber, requestedBranch) {
  ensureLatestMaster()

  const packageJson = readValidatedPackageJson()
  const packageName = packageJson.name

  ensureNpmAuth(packageName)
  fetchOriginAuthoritativeTags()

  const latest = latestAnnotatedReleaseTag()

  if (latest === null) {
    throw new Error(
      "release-patch: --retire-candidate could not find a valid annotated vX.Y.Z release tag to retire. The candidate " +
      "is the latest annotated release tag; nothing was retired or prepared."
    )
  }

  await runRetireCandidateMode(packageJson, packageName, latest, prNumber, requestedBranch)
}

/**
 * Retires a rejected candidate and prepares a fresh immutable one in its place. The candidate is the latest
 * annotated release tag, and it is only a candidate while npm does not hold its version and its commit never
 * reached the default branch: a published version is a shipped release, and a tagged commit already in master
 * history means its pull request merged. Both are refusals, not a retirement.
 *
 * The retired tag and its commit are never moved, deleted or re-pointed. The run records them and prepares the
 * next patch as a fresh candidate on its own branch with its own annotated tag, exactly as `--bump-branch`
 * does, and that candidate is finished only by its own pull request after its own required checks pass at its
 * exact head — a retired candidate can never authorize a publication.
 * @param {{name: string, version?: string, scripts?: Record<string, string>}} packageJson The validated manifest.
 * @param {string} packageName The validated package name.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}}} latest The candidate to retire.
 * @param {number} prNumber The candidate's own bump pull request.
 * @param {string | undefined} requestedBranch Branch for the fresh candidate, or undefined for the default.
 */
async function runRetireCandidateMode(packageJson, packageName, latest, prNumber, requestedBranch) {
  const config = parseGateConfig(readGateConfigFile())

  ensureGateConfigMatchesOrigin(config)

  const client = createProviderClient(config, gateFetch, readGateToken(config))
  const version = versionString(latest.version)
  const {tagObject, tagCommit} = annotatedTagObjects(latest.tag)

  ensureCandidateVersionIsUnpublished(packageName, version, latest.tag)
  ensureCandidateCommitIsUnmerged(packageName, version, latest.tag, tagCommit)

  const pull = await readVerifiedPullRequest(client, prNumber)

  ensureRetirementBelongsToCandidatePullRequest(pull, prNumber, latest.tag)
  ensureCandidateTagStillNamesTheRetiredCommit(latest.tag, tagObject, tagCommit)

  const nextVersion = deriveNextPatchVersion(latest.version)

  console.log(
    `release-patch: retiring ${latest.tag} (tag object ${tagObject} at commit ${tagCommit}, pull request ${prNumber} ` +
    `unmerged, ${packageName}@${version} absent from npm). The retired tag and commit stay on origin exactly as ` +
    `recorded and ${version} is never published. Preparing v${nextVersion} as the fresh candidate, which is finished ` +
    "only by its own pull request after its own required checks pass at its exact head."
  )

  runBumpBranchRelease(packageJson, packageName, nextVersion, requestedBranch)
}

/**
 * A version that npm holds is a shipped release, not a rejected candidate. Retiring it would rewrite the
 * record of what was published, so the refusal comes before any provider read or release mutation.
 * @param {string} packageName Validated package name.
 * @param {string} version Candidate version.
 * @param {string} releaseTag Candidate annotated release tag.
 */
function ensureCandidateVersionIsUnpublished(packageName, version, releaseTag) {
  if (lookupPublishedVersion(`${packageName}@${version}`).trim() === "") return

  throw new Error(
    `release-patch: ${packageName}@${version} is published on npm, so annotated ${releaseTag} is a release record ` +
    "and not a rejected candidate; --retire-candidate never retires a shipped release, and nothing was retired or " +
    "prepared."
  )
}

/**
 * A candidate whose tagged commit already belongs to origin master history was merged, so its finish step is
 * the exact-state recovery path. Preparing a fresh candidate in that state would race a release that is
 * already in the default branch.
 * @param {string} packageName Validated package name.
 * @param {string} version Candidate version.
 * @param {string} releaseTag Candidate annotated release tag.
 * @param {string} tagCommit Commit the annotated tag peels to.
 */
function ensureCandidateCommitIsUnmerged(packageName, version, releaseTag, tagCommit) {
  if (!gitSucceeds(["merge-base", "--is-ancestor", tagCommit, "origin/master"])) return

  throw new Error(
    `release-patch: ${packageName}@${version} is not published and ${releaseTag} commit ${tagCommit} is already an ` +
    "ancestor of origin/master, so its bump pull request merged. Run `release-patch --resume` to publish exactly " +
    `${releaseTag}; --retire-candidate never retires a candidate that reached the default branch, and nothing was ` +
    "retired or prepared."
  )
}

/**
 * Binds the retirement to the candidate's own bump pull request. A pull request that is merged, or whose head
 * branch belongs to a different candidate, is not evidence about this tag, so the run refuses instead of
 * retiring a candidate it cannot prove it owns.
 * @param {{number: number, headRef: string | null, merged: boolean}} pull Verified pull request state.
 * @param {number} prNumber Pull request number the operator named.
 * @param {string} releaseTag Candidate annotated release tag.
 */
function ensureRetirementBelongsToCandidatePullRequest(pull, prNumber, releaseTag) {
  const expectedBranch = defaultBumpBranchName(releaseTag)

  if (pull.merged) {
    throw new Error(
      `release-patch: pull request ${prNumber} is merged, so ${releaseTag} reached the default branch; the finish ` +
      "step is `release-patch --resume`, and nothing was retired or prepared."
    )
  }

  if (pull.headRef !== expectedBranch) {
    throw new Error(
      `release-patch: pull request ${prNumber} is not the bump pull request for ${releaseTag}: its head branch is ` +
      `${pull.headRef ?? "unreadable"}, not ${expectedBranch}. Refusing to retire a candidate this pull request does ` +
      "not own; nothing was retired or prepared."
    )
  }
}

/**
 * The provider read takes time, and a tag that moved on origin during it means someone else is acting on the
 * same candidate. Re-reading origin's own tag refs after the provider call turns that race into a refusal
 * rather than a retirement of whatever the tag happens to name now; a local re-read would miss it.
 * @param {string} releaseTag Candidate annotated release tag.
 * @param {string} tagObject Tag object read before the provider call.
 * @param {string} tagCommit Commit the tag peels to, read before the provider call.
 */
function ensureCandidateTagStillNamesTheRetiredCommit(releaseTag, tagObject, tagCommit) {
  const tagRef = `refs/tags/${releaseTag}`
  const remote = remoteRefObjects([tagRef, `${tagRef}^{}`])

  if (remote.get(tagRef) === tagObject && remote.get(`${tagRef}^{}`) === tagCommit) return

  throw new Error(
    `release-patch: origin no longer carries ${releaseTag} at tag object ${tagObject} commit ${tagCommit} after ` +
    "the retirement read its pull request; the candidate state is raced, so nothing was retired or prepared."
  )
}

/** @typedef {(url: string, init: {method: string, headers: Record<string, string>, body?: string}) => Promise<{status: number, payload: unknown}>} GateFetchImpl */

/**
 * @param {string} text Provider response body.
 * @returns {unknown} Parsed JSON, or the raw text when the provider did not answer JSON.
 */
function parseProviderJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** @type {GateFetchImpl} */
const gateFetch = async (url, init) => {
  const response = await fetch(url, init)

  return {status: response.status, payload: parseProviderJson(await response.text())}
}

/**
 * Reads the consumer's declared required-check matrix. The helper cannot know a repository's required
 * checks without a declaration, because a missing context is only detectable against a declared one.
 * @returns {unknown} Parsed `release-gate.json` from the package root.
 */
function readGateConfigFile() {
  const gatePath = resolve(process.cwd(), "release-gate.json")

  if (!existsSync(gatePath)) {
    throw new Error(
      "release-patch: the pull-request owner flow needs release-gate.json in the package root, declaring provider, " +
      "host, owner, repo and the required contexts. Nothing was merged or published."
    )
  }

  return JSON.parse(readFileSync(gatePath, "utf8"))
}

/**
 * The checkout's repository identity is host, owner and repository — never the transport endpoint. The same
 * repository is reached over SSH on any port and over HTTPS, and the gate then reads verdicts from the
 * provider's API host, so userinfo and the port are captured separately and normalized out of the host.
 * Declaring a transport port in release-gate.json would break those reads instead of fixing them.
 * @param {string} pushUrl Origin's push URL.
 * @returns {{host: string, owner: string, repo: string}} The checkout's repository identity.
 */
function originRepositoryIdentity(pushUrl) {
  const match = /^(?:(?:https?:\/\/|ssh:\/\/)(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(pushUrl)

  if (match === null) {
    throw new Error(
      "release-patch: origin's push URL must identify one unambiguous host and owner/repository before the gate can " +
      "read provider state; nothing was merged or published."
    )
  }

  return {host: match[1], owner: match[2], repo: match[3]}
}

/**
 * Refuses a gate that names a different repository than the checkout it runs in, so a verdict read from
 * another project can never authorize this release.
 * @param {{provider: string, host: string, owner: string, repo: string}} config Validated gate configuration.
 */
function ensureGateConfigMatchesOrigin(config) {
  const identity = originRepositoryIdentity(originPushUrl())

  if (identity.host !== config.host || identity.owner !== config.owner || identity.repo !== config.repo) {
    throw new Error(
      `release-patch: release-gate.json declares ${config.owner}/${config.repo} on ${config.host}, but this checkout's ` +
      `origin is ${identity.owner}/${identity.repo} on ${identity.host}; refusing to gate this release on another ` +
      "repository's checks. Nothing was merged or published."
    )
  }
}

/**
 * Reads the provider bearer token from the environment. The value is never printed.
 * @param {{tokenEnv: string}} config Validated gate configuration.
 * @returns {string} Bearer token.
 */
function readGateToken(config) {
  const token = (process.env[config.tokenEnv] ?? "").trim()

  if (token === "") {
    throw new Error(`release-patch: the pull-request owner flow needs a provider token in ${config.tokenEnv}; nothing was merged or published.`)
  }

  return token
}

/**
 * Finds the annotated release tag whose commit is exactly the pull request head. A pull request is a
 * release candidate only when a tag names that commit, so a retry cannot finish a different release.
 * @param {string} headSha The pull request's exact live head commit.
 * @returns {GateCandidate} The bound candidate, including its immutable annotated tag object.
 */
function findAnnotatedTagAtCommit(headSha) {
  const matches = annotatedReleaseTags().filter((entry) => annotatedTagObjects(entry.tag).tagCommit === headSha)

  if (matches.length === 0) {
    throw new Error(
      `release-patch: no annotated vX.Y.Z release tag peels to the pull request head ${headSha}, so this pull request ` +
      "is not a tagged release candidate; nothing was merged or published."
    )
  }

  if (matches.length > 1) {
    throw new Error(
      `release-patch: ${matches.length} annotated release tags peel to the pull request head ${headSha}; refusing to ` +
      "choose which release this pull request belongs to; nothing was merged or published."
    )
  }

  return {...matches[0], tagCommit: headSha, tagObject: annotatedTagObjects(matches[0].tag).tagObject}
}

/**
 * @param {{merged: boolean, mergeCommitSha: string | null}} readback Merge readback.
 * @param {number} prNumber Pull request number.
 * @returns {string} The merge commit the provider reports.
 */
function ensureMergeCommitReported(readback, prNumber) {
  if (readback.merged && readback.mergeCommitSha !== null) return readback.mergeCommitSha

  throw new Error(
    `release-patch: pull request ${prNumber} did not report a merge commit, so nothing was published. Re-read the ` +
    "merge through the provider before finishing this release."
  )
}

/**
 * @param {string} commit Commit to test.
 * @param {string} ancestorRef Ref that must contain it.
 * @param {string} reason Diagnostic for the failed ancestry.
 */
function ensureAncestry(commit, ancestorRef, reason) {
  if (gitSucceeds(["merge-base", "--is-ancestor", commit, ancestorRef])) return

  throw new Error(`release-patch: ${reason}; nothing was published.`)
}

/**
 * @param {{tag: string, tagCommit: string}} candidate Bound candidate.
 */
function ensureRemoteTagAtCommit(candidate) {
  const tagRef = `refs/tags/${candidate.tag}^{}`
  const remoteTagCommit = remoteRefObjects([tagRef]).get(tagRef)

  if (remoteTagCommit === candidate.tagCommit) return

  throw new Error(
    `release-patch: origin carries ${candidate.tag} at ${remoteTagCommit ?? "nothing"}, not the gated commit ` +
    `${candidate.tagCommit}; nothing was published.`
  )
}

/**
 * Proves the merge landed the gated source on the default branch and that the annotated tag still names
 * that source. A merge that did not reach master, a squash or rebase that rewrote the tagged commit, or a
 * readback whose head is not the gated commit all refuse before any publication.
 * @param {{number: number, merged: boolean, mergeCommitSha: string | null, headSha: string | null}} readback Merge readback.
 * @param {number} prNumber Pull request number.
 * @param {string} gatedHeadSha Head the gate verdict covered.
 * @param {{tag: string, tagCommit: string}} candidate Bound candidate.
 */
function ensureMergeReadback(readback, prNumber, gatedHeadSha, candidate) {
  const mergeCommitSha = ensureMergeCommitReported(readback, prNumber)

  if (readback.headSha === gatedHeadSha) {
    runArgs("git", ["fetch", "--no-tags", "origin", "master"])

    ensureAncestry(mergeCommitSha, "origin/master", `merge commit ${mergeCommitSha} is not an ancestor of origin/master, so the pull request did not land on the default branch`)
    ensureAncestry(candidate.tagCommit, mergeCommitSha, `annotated ${candidate.tag} commit ${candidate.tagCommit} is not an ancestor of merge commit ${mergeCommitSha}; a squash or rebase merge rewrote the tagged source`)
    ensureRemoteTagAtCommit(candidate)

    return
  }

  throw new Error(
    `release-patch: pull request ${prNumber} head is ${readback.headSha ?? "unreadable"} after the merge, not the gated ` +
    `head ${gatedHeadSha}; the gate verdict does not cover this source, so nothing was published.`
  )
}

/** @typedef {ReturnType<typeof createProviderClient>} GateClient */

/**
 * @param {GateClient} client Provider client.
 * @param {number} prNumber Pull request number.
 * @returns {Promise<{number: number, state: string, merged: boolean, mergeable: boolean, headSha: string, headRef: string | null, mergeCommitSha: string | null}>} Verified pull request state.
 */
async function readVerifiedPullRequest(client, prNumber) {
  const pull = await client.readPullRequest(prNumber)

  if (pull.number !== prNumber) {
    throw new Error(`release-patch: the provider returned pull request ${pull.number} for ${prNumber}; nothing was merged or published.`)
  }

  const headSha = pull.headSha

  if (headSha === null) {
    throw new Error(`release-patch: pull request ${prNumber} has no readable head commit; nothing was merged or published.`)
  }

  return {...pull, headSha}
}

/**
 * @param {GateClient} client Provider client.
 * @param {{requiredContexts: string[]}} config Validated gate configuration.
 * @param {number} prNumber Pull request number.
 * @param {string} headSha The pull request's exact live head.
 * @returns {Promise<{passed: boolean, headSha: string, reasons: string[]}>} Gate verdict for that head.
 */
async function readGateVerdict(client, config, prNumber, headSha) {
  const generation = await client.readStatuses(headSha)
  const gate = evaluateRequiredChecks(generation.reportedSha, generation.rows, config.requiredContexts)

  if (gate.passed) return gate

  throw new Error(
    `release-patch: the required-checks gate is not satisfied for pull request ${prNumber} at ${gate.headSha}: ` +
    `${gate.reasons.join("; ")}. Nothing was merged or published.`
  )
}

/**
 * Merges through the provider's normal endpoint, refusing a head that moved after the gate read instead of
 * re-deciding from stale evidence.
 * @param {GateClient} client Provider client.
 * @param {number} prNumber Pull request number.
 * @param {string} gatedHeadSha Head the gate verdict covered.
 */
async function mergeCandidatePullRequest(client, prNumber, gatedHeadSha) {
  const current = await client.readPullRequest(prNumber)

  if (current.headSha !== gatedHeadSha) {
    throw new Error(
      `release-patch: pull request ${prNumber} head moved from the gated head ${gatedHeadSha} to ` +
      `${current.headSha ?? "unreadable"}; the gate verdict does not cover this source, so nothing was merged or published.`
    )
  }

  if (!current.mergeable) {
    throw new Error(`release-patch: pull request ${prNumber} is not mergeable at ${gatedHeadSha}; nothing was merged or published.`)
  }

  await client.mergePullRequest(prNumber, gatedHeadSha)
}

/**
 * The finish step publishes the latest annotated tag, so the gated candidate must be that tag or the flow
 * would publish a different release than the one it gated and merged.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}, tagCommit: string}} candidate Bound candidate.
 */
function ensureCandidateIsLatestTag(candidate) {
  const latest = latestAnnotatedReleaseTag()

  if (latest !== null && latest.tag === candidate.tag) return

  throw new Error(
    `release-patch: the gated candidate ${candidate.tag} is not the latest annotated release tag ` +
    `(${latest === null ? "none found" : latest.tag}); the finish step would publish a different release, so nothing was published.`
  )
}

/**
 * @param {GateCandidate} candidate Candidate the gate admitted.
 * @returns {boolean} Whether the tag now peels to a different object or commit than the gated one.
 */
function candidateTagMoved(candidate) {
  const objects = annotatedTagObjects(candidate.tag)

  return objects.tagCommit !== candidate.tagCommit || objects.tagObject !== candidate.tagObject
}

/**
 * @param {GateCandidate} candidate Candidate the gate admitted.
 * @param {{tag: string, version: {major: number, minor: number, patch: number}} | null} latest Release the finish now resolves.
 * @returns {boolean} Whether the finish still resolves exactly the gated candidate.
 */
function candidateIsStillTheResolvedRelease(candidate, latest) {
  if (latest === null || latest.tag !== candidate.tag) return false

  return candidateTagMoved(candidate) === false
}

/**
 * Re-proves the candidate the gate admitted at a later stage of the same transaction. The finish resolves
 * the release it publishes from the tag set again, so a candidate superseded, moved or re-pointed between
 * the gate and this point must stop the run rather than be replaced by whatever the tag set now names.
 * @param {GateCandidate} candidate Candidate the gate admitted.
 * @param {string} stage Stage the revalidation runs at.
 */
function ensureGatedCandidateStillBound(candidate, stage) {
  const latest = latestAnnotatedReleaseTag()

  if (candidateIsStillTheResolvedRelease(candidate, latest)) return

  const resolved = latest === null ? "no annotated release tag" : latest.tag

  throw new Error(
    `release-patch: the gated candidate ${candidate.tag} at commit ${candidate.tagCommit} with tag object ${candidate.tagObject} ` +
    `is no longer the release resolved at ${stage} (${resolved}); nothing was published.`
  )
}

/**
 * Runs the owner flow for one candidate pull request: gate the complete required matrix at its exact live
 * head, merge through the provider's normal endpoint with that same head pinned in the request, bind the
 * merge readback to the tagged candidate, then finish exactly that tagged source. The candidate object the
 * gate admitted is carried through the finish transaction and re-proved at the worktree boundary and at
 * the publication boundary, so a candidate superseded inside the run cannot be swapped for a newer release.
 * Every refusal happens before any mutation, and a retry re-reads provider state instead of reusing an
 * earlier decision.
 * @param {number} prNumber Candidate pull request number.
 */
async function runFinishThroughPrMode(prNumber) {
  const config = parseGateConfig(readGateConfigFile())

  ensureGateConfigMatchesOrigin(config)

  const client = createProviderClient(config, gateFetch, readGateToken(config))
  const pull = await readVerifiedPullRequest(client, prNumber)
  const gate = await readGateVerdict(client, config, prNumber, pull.headSha)

  fetchTags()

  const candidate = findAnnotatedTagAtCommit(pull.headSha)

  if (!pull.merged) await mergeCandidatePullRequest(client, prNumber, gate.headSha)

  const readback = await client.readPullRequest(prNumber)

  ensureMergeReadback(readback, prNumber, gate.headSha, candidate)
  ensureCandidateIsLatestTag(candidate)

  console.log(
    `release-patch: pull request ${prNumber} is gated at ${gate.headSha} and merged as ${readback.mergeCommitSha}; ` +
    `finishing exactly ${candidate.tag} from that merged source.`
  )

  runResumeMode({pushDefaultBranch: false, candidate})
}

/** @typedef {(mode: CliMode) => void | Promise<void>} CliModeRunner */

/** @type {Map<string, CliModeRunner>} */
const cliModeRunners = new Map([
  ["help", () => { console.log(helpText) }],
  ["normal", () => runTagDerivedMode(undefined, undefined, undefined, undefined)],
  ["resume", () => runResumeMode({pushDefaultBranch: true})],
  ["bumpBranch", (/** @type {CliMode} */ mode) => runTagDerivedMode(undefined, undefined, true, mode.branch)],
  ["reconcilePublished", (/** @type {CliMode} */ mode) => runTagDerivedMode(mode.reconcilePublished, mode.expectedGitHead, undefined, undefined)],
  ["bootstrapPublished", (/** @type {CliMode} */ mode) => runBootstrapMode(/** @type {string} */ (mode.bootstrapPublished), /** @type {string} */ (mode.expectedGitHead))],
  ["retireCandidate", (/** @type {CliMode} */ mode) => runRetirementMode(/** @type {number} */ (mode.retireCandidate), mode.branch)],
  ["finishThroughPr", (/** @type {CliMode} */ mode) => runFinishThroughPrMode(/** @type {number} */ (mode.finishThroughPr))]
])

/**
 * Runs the parsed mode. The clean-tree preflight stays before every mode that can mutate release state, so
 * stray edits can never leak into a release commit and a branch switch can never clobber uncommitted work.
 * @param {string[]} argv The full `process.argv`.
 */
async function main(argv) {
  const mode = parseCliArgs(argv)
  const runner = cliModeRunners.get(mode.kind)

  if (runner === undefined) throw new Error(`release-patch: no release runner for mode ${mode.kind}.`)

  if (mode.kind !== "help") ensureCleanWorkingTree()

  await runner(mode)
}

try {
  await main(process.argv)
} catch (error) {
  process.exitCode = 1
  console.error(error instanceof Error ? error.message : String(error))
}
