// Provider gate for the pull-request owner flow. The required-checks verdict at the candidate pull
// request's exact live head is what admits the merge, and the merge readback is what binds the
// publication to that same source. Nothing is cached between runs: every run re-reads the pull request
// and the current generation, so a stale retry can never act on an earlier decision or select a
// different release.

/** @typedef {"forgejo" | "github"} GateProvider */
/** @typedef {{provider: GateProvider, host: string, owner: string, repo: string, requiredContexts: string[], tokenEnv: string}} GateConfig */
/** @typedef {{status: number, payload: unknown}} ProviderResponse */
/** @typedef {(url: string, init: {method: string, headers: Record<string, string>, body?: string}) => Promise<ProviderResponse>} FetchImpl */
/** @typedef {{number: number, state: string, merged: boolean, mergeable: boolean, headSha: string | null, headRef: string | null, mergeCommitSha: string | null}} PullRequestState */
/** @typedef {{context: string, status: string, description: string, generationTime: string, generationId: string | null}} CheckRow */
/** @typedef {{passed: boolean, headSha: string, reasons: string[]}} GateVerdict */
/** @typedef {{reportedSha: string, rows: CheckRow[]}} CheckGeneration */

const terminalSuccessStatuses = new Set(["success"])
const supportedGateProviders = new Set(["forgejo", "github"])
const defaultGateTokenEnv = "RELEASE_PATCH_GATE_TOKEN"

/**
 * @param {unknown} value Field value.
 * @returns {string} The value as text, or an empty string when the provider did not send a string.
 */
function gateText(value) {
  return typeof value === "string" ? value : ""
}

/**
 * @param {unknown} value Field value.
 * @returns {string | null} The value as text, or null when absent.
 */
function gateNullableText(value) {
  return typeof value === "string" ? value : null
}

/**
 * @param {unknown} value Field value.
 * @param {string} field Field name for the diagnostic.
 * @returns {string} Non-empty trimmed value.
 */
function requiredGateField(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`release-patch: release-gate.json field ${field} must be a non-empty string.`)
  }

  return value.trim()
}

/**
 * A missing required context is only detectable against a declared matrix, so an empty declaration
 * refuses instead of guessing which checks the repository requires.
 * @param {unknown} value Declared contexts.
 * @returns {string[]} Non-empty context names.
 */
function requiredContextsOf(value) {
  const names = (Array.isArray(value) ? value : []).map((context) => gateText(context).trim())

  if (names.length === 0) {
    throw new Error(
      "release-patch: release-gate.json must declare a non-empty requiredContexts list; without a declared matrix " +
      "a missing required check cannot be detected."
    )
  }

  if (names.some((name) => name === "")) {
    throw new Error("release-patch: release-gate.json requiredContexts must contain only non-empty context names.")
  }

  return names
}

/**
 * Validates the consumer's declared gate.
 * @param {unknown} raw Parsed `release-gate.json`.
 * @returns {GateConfig} Validated gate configuration.
 */
export function parseGateConfig(raw) {
  const candidate = /** @type {Record<string, unknown>} */ (Object(raw))
  const provider = gateText(candidate.provider).trim()

  if (!supportedGateProviders.has(provider)) {
    throw new Error("release-patch: release-gate.json must declare provider as `forgejo` or `github`.")
  }

  return {
    provider: /** @type {GateProvider} */ (provider),
    host: requiredGateField(candidate.host, "host"),
    owner: requiredGateField(candidate.owner, "owner"),
    repo: requiredGateField(candidate.repo, "repo"),
    requiredContexts: requiredContextsOf(candidate.requiredContexts),
    tokenEnv: candidate.tokenEnv === undefined ? defaultGateTokenEnv : requiredGateField(candidate.tokenEnv, "tokenEnv")
  }
}

/**
 * @param {GateConfig} config Validated configuration.
 * @returns {string} Provider API base for the configured repository.
 */
function providerApiBase(config) {
  if (config.provider === "github") return `https://api.github.com/repos/${config.owner}/${config.repo}`

  return `https://${config.host}/api/v1/repos/${config.owner}/${config.repo}`
}

/**
 * @param {unknown} payload Provider pull response.
 * @param {number} number Requested pull request number.
 * @returns {PullRequestState} Pull request state.
 */
function parsePullRequestState(payload, number) {
  const candidate = /** @type {Record<string, unknown>} */ (Object(payload))
  const head = /** @type {Record<string, unknown>} */ (Object(candidate.head ?? {}))

  return {
    number: Number(candidate.number ?? number),
    state: gateText(candidate.state),
    merged: candidate.merged === true,
    mergeable: candidate.mergeable === true,
    headSha: gateNullableText(head.sha),
    headRef: gateNullableText(head.ref),
    mergeCommitSha: gateNullableText(candidate.merge_commit_sha)
  }
}

/**
 * The generation a row was posted by, read from the row's own target link: every lane of one build
 * generation links to the same generation page and differs only in its query parameters. A row the
 * provider posted without a target link carries no generation identity and is judged on its own for the
 * exact commit.
 * @param {string} targetUrl Row target link.
 * @returns {string | null} Generation identity, or null when the row carries none.
 */
function generationIdOf(targetUrl) {
  const identity = targetUrl.split("?")[0].trim()

  return identity === "" ? null : identity
}

/**
 * Reads one status row. Forgejo rows carry `status` and leave `state` null while GitHub rows carry
 * `state`, so both shapes are accepted without assuming which provider answered.
 * @param {unknown} raw Row payload.
 * @returns {CheckRow} Normalized row.
 */
function parseCheckRow(raw) {
  const row = /** @type {Record<string, unknown>} */ (Object(raw))

  return {
    context: gateText(row.context),
    status: (gateText(row.status) || gateText(row.state)).toLowerCase(),
    description: gateText(row.description),
    generationTime: gateText(row.created_at) || gateText(row.updated_at),
    generationId: generationIdOf(gateText(row.target_url))
  }
}

/**
 * Keeps only the newest row per context, because the combined-status read returns the whole history and a
 * superseded cohort can sit next to the generation that actually decided the gate.
 * @param {CheckRow[]} rows Rows read for one commit.
 * @returns {CheckRow[]} Newest row per context.
 */
function newestRowPerContext(rows) {
  /** @type {Map<string, CheckRow>} */
  const newest = new Map()

  for (const row of rows) {
    const current = newest.get(row.context)

    if (current === undefined || row.generationTime >= current.generationTime) newest.set(row.context, row)
  }

  return [...newest.values()]
}

/**
 * The generation a verdict must come from: the newest generation the provider reported for this commit.
 * @param {CheckRow[]} rows Rows read for one commit.
 * @returns {string | null} Current generation identity, or null when no reported row carries one.
 */
function currentGenerationId(rows) {
  const identified = rows.filter((row) => row.generationId !== null)

  if (identified.length === 0) return null

  return identified.reduce((newest, row) => (row.generationTime >= newest.generationTime ? row : newest)).generationId
}

/**
 * A row left behind by an older generation is not evidence about the current one: on the same commit, a
 * partial replacement generation would otherwise pass on the previous generation's green rows.
 * @param {CheckRow} row Newest row for a context.
 * @param {string | null} currentGeneration Generation the verdict must come from.
 * @returns {string | null} Refusal reason, or null when the row belongs to that generation.
 */
function generationReason(row, currentGeneration) {
  if (row.generationId === null || row.generationId === currentGeneration) return null

  return `context ${JSON.stringify(row.context)} reports generation ${row.generationId}, not the current generation ${currentGeneration}`
}

/**
 * A superseded row is bookkeeping for a generation that was replaced, never a verdict, even when the
 * provider stores it as a terminal status.
 * @param {CheckRow} row Row to classify.
 * @returns {boolean} Whether the row belongs to a superseded generation.
 */
function isSuperseded(row) {
  return row.status.includes("superseded") || row.description.toLowerCase().includes("superseded")
}

/**
 * @param {CheckRow} row Newest row for a context.
 * @param {string} label Context label for the diagnostic.
 * @returns {string | null} Refusal reason, or null when the row is a terminal success.
 */
function rowReason(row, label) {
  if (isSuperseded(row)) return `${label} is superseded (${row.status})`
  if (terminalSuccessStatuses.has(row.status)) return null

  return `${label} reports ${row.status}`
}

/**
 * @param {CheckRow[]} newest Newest row per context.
 * @param {string | null} currentGeneration Generation the verdict must come from.
 * @returns {string[]} Reasons from the rows the provider reported.
 */
function reportedRowReasons(newest, currentGeneration) {
  return newest
    .flatMap((row) => [rowReason(row, `context ${JSON.stringify(row.context)}`), generationReason(row, currentGeneration)])
    .filter((reason) => reason !== null)
}

/**
 * @param {CheckRow[]} newest Newest row per context.
 * @param {string[]} requiredContexts Declared required matrix.
 * @returns {string[]} Reasons for declared contexts the generation does not cover.
 */
function missingContextReasons(newest, requiredContexts) {
  return requiredContexts
    .filter((context) => !newest.some((row) => row.context === context))
    .map((context) => `required context ${JSON.stringify(context)} is missing`)
}

/**
 * Judges the current generation for the exact live head. A provider's `mergeable` flag is never a verdict:
 * every declared required context must have a newest row reporting a terminal success for this exact
 * commit, and that row must belong to the single current generation the provider reported for the commit.
 * A missing, pending, failed, superseded, generation-inherited or head-mismatched row refuses. Contexts
 * outside the declared matrix are still judged, so a matrix that grew cannot pass on a partial tally.
 * @param {string} reportedSha Commit the provider reported the rows for.
 * @param {CheckRow[]} rows Rows read for that commit.
 * @param {string[]} requiredContexts Declared required matrix.
 * @returns {GateVerdict} Verdict and the reasons it refused.
 */
export function evaluateRequiredChecks(reportedSha, rows, requiredContexts) {
  if (rows.length === 0) {
    return {passed: false, headSha: reportedSha, reasons: ["no check rows were reported for this head"]}
  }

  const newest = newestRowPerContext(rows)
  const reasons = [...reportedRowReasons(newest, currentGenerationId(rows)), ...missingContextReasons(newest, requiredContexts)]

  return {passed: reasons.length === 0, headSha: reportedSha, reasons}
}

/**
 * The provider's own documented merge request. Forgejo takes `POST` with `Do` plus `head_commit_id`
 * (`MergePullRequestForm` in `services/forms/repo_form.go`); GitHub takes `PUT` with `merge_method` plus
 * `sha` ("SHA that pull request head must match to allow merge"). Sending each provider its own contract is
 * what makes the pinned head a guard the provider enforces rather than a field it ignores.
 * @param {GateProvider} provider Provider the gate is configured for.
 * @param {string} gatedHeadSha Head the gate verdict covered.
 * @returns {{method: string, body: Record<string, string>}} Merge verb and body.
 */
function mergeRequestFor(provider, gatedHeadSha) {
  return provider === "github"
    ? {method: "PUT", body: {merge_method: "merge", sha: gatedHeadSha}}
    : {method: "POST", body: {Do: "merge", head_commit_id: gatedHeadSha}}
}

/**
 * Builds the provider client. Only the documented pull-request and commit-status routes are reachable,
 * and the merge request is the provider's own verb and body shape, so the flow uses the same endpoint a
 * human owner would rather than any privileged path.
 * @param {GateConfig} config Validated configuration.
 * @param {FetchImpl} fetchImpl HTTP implementation.
 * @param {string} token Bearer token.
 * @returns {{readPullRequest: (number: number) => Promise<PullRequestState>, readStatuses: (sha: string) => Promise<CheckGeneration>, mergePullRequest: (number: number, gatedHeadSha: string) => Promise<void>}} Provider client.
 */
export function createProviderClient(config, fetchImpl, token) {
  const base = providerApiBase(config)

  /**
   * @param {string} method HTTP method.
   * @param {string} path Route below the repository base.
   * @param {unknown} body JSON body for a write.
   * @returns {Promise<ProviderResponse>} Provider response.
   */
  async function call(method, path, body) {
    return fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: `token ${token}`,
        accept: "application/json",
        ...(body === undefined ? {} : {"content-type": "application/json"})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  }

  /**
   * @param {number} number Pull request number.
   * @returns {Promise<PullRequestState>} Pull request state.
   */
  async function readPullRequest(number) {
    const response = await call("GET", `/pulls/${number}`, undefined)

    if (response.status !== 200) {
      throw new Error(
        `release-patch: could not read pull request ${number} from ${config.owner}/${config.repo} on ${config.host} ` +
        `(HTTP ${response.status}); nothing was merged or published.`
      )
    }

    return parsePullRequestState(response.payload, number)
  }

  /**
   * @param {string} sha Commit to read the current generation for.
   * @returns {Promise<CheckGeneration>} Rows reported for that commit.
   */
  async function readStatuses(sha) {
    const response = await call("GET", `/commits/${sha}/status`, undefined)

    if (response.status !== 200) {
      throw new Error(
        `release-patch: could not read the check generation for ${sha} from ${config.owner}/${config.repo} on ` +
        `${config.host} (HTTP ${response.status}); nothing was merged or published.`
      )
    }

    const payload = /** @type {Record<string, unknown>} */ (Object(response.payload))

    return {reportedSha: gateText(payload.sha) || sha, rows: Array.isArray(payload.statuses) ? payload.statuses.map(parseCheckRow) : []}
  }

  /**
   * Merges through the provider's normal endpoint with the gated commit pinned in the request body, so the
   * provider decides at the moment of the merge rather than on an earlier read: a head that moved between
   * the last read and this request is refused by the provider instead of merged.
   * @param {number} number Pull request number.
   * @param {string} gatedHeadSha Head the gate verdict covered.
   */
  async function mergePullRequest(number, gatedHeadSha) {
    const request = mergeRequestFor(config.provider, gatedHeadSha)
    const response = await call(request.method, `/pulls/${number}/merge`, request.body)

    if (response.status !== 200) {
      throw new Error(
        `release-patch: the provider refused the normal merge of pull request ${number} at ${gatedHeadSha} ` +
        `(HTTP ${response.status}); nothing was published.`
      )
    }
  }

  return {readPullRequest, readStatuses, mergePullRequest}
}
