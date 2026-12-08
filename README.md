# release-patch

Bump the patch version, sync `master`, commit, tag, push and publish an npm package — all with a single command.

`release-patch` wraps the repetitive steps of cutting a patch release so any package can adopt the same flow just by installing it.

**Git tags are the source of truth for versioning.** The next version is derived from the latest annotated `vX.Y.Z` tag, never from the `version` field in `package.json`.

## What it does

When run from a package's root directory, a normal patch release:

1. Verifies the working tree is clean (`git status --porcelain`) and aborts on uncommitted changes, before touching any branch, so stray edits can never leak into the release commit and syncing `master` can never clobber uncommitted work.
2. Syncs `master` with `origin/master` (`git checkout master`, `git fetch`, then a fast-forward-only `git merge --ff-only origin/master`). If local `master` has diverged from `origin`, the sync fails loudly instead of inventing a merge commit that would then be tagged and published as a release.
3. Reads and validates `package.json` **from the synced `master` checkout** (never stale feature-branch metadata): it must declare a `name` that npm itself accepts (validated with [`validate-npm-package-name`](https://www.npmjs.com/package/validate-npm-package-name), so scoped names pass and bad characters, capitals, length or reserved names fail) and must not be marked `"private": true`. A missing, invalid or private name fails here, before any release mutation.
4. Resolves npm authentication without treating a refused account endpoint as "no credentials". `npm whoami` asks npm's account endpoints, which answer 401 for a granular access token even when the same token publishes normally. When it fails, the gate asks only whether a credential exists at all — an `_authToken` entry in npm's user or global config, or `NPM_TOKEN`/`NODE_AUTH_TOKEN` in the environment — and when the environment offers one, configures it for the registry this package publishes to. Publication then decides whether the credential works. An interactive `npm login` runs only when no credential exists and the session can answer its prompts; in a non-interactive session the release aborts before any mutation and names the credential sources to configure. See [npm authentication](#npm-authentication).
5. Fetches tags (`git fetch origin --tags`) and enumerates them with `git for-each-ref`, keeping only **annotated** `vX.Y.Z` tag objects. Lightweight tags, pre-release/build tags and malformed tags are ignored — an annotated `v1.0.0` wins over a lightweight `v9.9.9`. The latest annotated tag is the current released baseline. If no valid annotated release tag exists, it fails clearly with separate instructions for a brand-new package or an already-published no-tag package instead of guessing.
6. Confirms the latest annotated tag is actually published on npm. A normal release never skips an unpublished latest tag: if the baseline tag is not on npm, it blocks with instructions to inspect it and, if it was tagged but never published, finish it with `release-patch --resume`.
7. Derives the next version by incrementing the patch component of the published latest tag, and checks the registry for that exact `<package>@<version>` (`npm view <package>@<version> version`), passing the package name as a process argument, never through a shell. If that exact version already exists, it fails as a duplicate. Only an unambiguous npm `E404` code means the version is available; any other outcome — a network/auth/registry error, or an `E404` mixed with another error code — is treated as blocking uncertainty, and the release aborts before any mutation rather than risk an overwrite or a race.
8. Installs dependencies (`npm install`, or `npm install --no-package-lock` when neither `package-lock.json` nor `npm-shrinkwrap.json` exists).
9. Writes the exact derived version without creating a git tag (`npm version <version> --no-git-tag-version`).
10. Runs `npm run build` **only if** the package defines a `build` script and its `version`/`postversion` lifecycle scripts do not already run `build`.
11. Runs a publish dry-run (`npm publish --dry-run`) as a gate — **before** creating the release commit or tag — so a bad tarball or packaging error surfaces while everything is still local. The dry-run pushes no Git refs and publishes no package, though its lifecycle scripts (`prepublishOnly`, `prepack`, `prepare`) may still have external side effects. Running it before the commit and tag means a failed dry-run leaves no local tag behind to poison the next version derivation.
12. Commits exactly `package.json`, `package-lock.json` and `npm-shrinkwrap.json` when present (`chore: bump patch version`), each staged by name — never `git add -A`. This commit is the exact release commit.
13. Refuses to continue if any tracked or untracked, non-ignored change remains in the working tree after that commit. A build or dry-run lifecycle script that emits generated files or secrets outside the intended commit blocks the release with an actionable error rather than being swept into the tag and push.
14. Creates an annotated tag on that release commit (`git tag -a v<version> -m v<version>`).
15. Pushes the release commit and its exact tag to `origin` atomically in a single non-force push (`git push --atomic origin master v<version>`), so `master` is never published without its matching release tag.
16. Publishes to npm (`npm publish`). If the publish fails **after** the atomic push, the commit and tag are already public, so it surfaces precise recovery instructions to finish with `release-patch --resume` and preserves the non-zero exit. npm's own output is captured and replayed unchanged, and a refusal is classified per package: `401` means the credential itself was refused, `403` means the credential may not publish this package, and a `404` on the package `PUT` is reported as **ambiguous** — it is what a granular token whose scope excludes the package answers, and it is also what a revoked token answers, so the response alone cannot establish the token's scope. An unclassified failure keeps the recovery instruction without inventing a credential diagnosis.
17. Verifies the published version is live on the registry (`npm view <package>@<version> version`). Because npm's read path can lag a successful publish, verification makes up to 10 attempts across a bounded 150-second window (waiting 1, 2, 4, 8, 15, then 30 seconds between checks) and prints progress before each wait. Only an unambiguous `E404` is retried; network, authentication, mixed-code, and other ambiguous registry errors fail closed immediately. If the version remains unavailable after the bounded window, the command exits non-zero and directs recovery through `release-patch --resume`; it never publishes again as a fallback. The package name comes from `package.json` and is passed as a process argument, never through a shell, so hostile metadata cannot inject commands.

The manifest is read and validated from the fast-forwarded `master`, and the baseline-published and duplicate preflights run, before any release mutation — so validation and duplicate detection reflect exactly what will be published, and no version bump, commit, tag, push, dry-run, or publish happens until the version is confirmed available. The clean-tree check and the `master` sync are the only Git side effects that precede validation. The install step runs before the version write so `version` lifecycle scripts and the pre-push build gate use dependencies from the synced package. The version is derived from tags *before* the install so the release fails fast when no valid tag exists.

Because the annotated tag is created on the release commit itself (rather than relying on `npm version`'s implicit commit/tag), the tag always points at exactly the commit that records the version bump. Only `package.json`, `package-lock.json` and `npm-shrinkwrap.json` (when present) are committed; the `npm run build` step is a pre-push gate whose output is intentionally **not** committed (and, if it produces non-ignored files, is caught by the stray-change check). `npm publish` produces the published artifact from a fresh build via its own lifecycle scripts.

`npm publish` still runs npm lifecycle scripts such as `prepublishOnly`, `prepack`, and `prepare`. Those hooks run after `release-patch` pushes the version commit, so they do not replace the pre-push build gate.

## npm authentication

Nothing before the publication request can prove that a credential can publish a package, so the gate
only decides whether a credential exists and then lets publication decide whether it works.

- `npm whoami` asks npm's account endpoints (`/-/whoami`). Those endpoints answer 401 for a granular
  access token even when the same token publishes normally, and answer the identical 401 for an invalid
  token, so they prove invalidity at most and never scope. A refused `npm whoami` is therefore not read
  as "no credentials".
- `npm publish --dry-run` makes no authenticated request at all, so it cannot prove a credential either.
- npm does not read a bare `NPM_TOKEN` or a bare `NODE_AUTH_TOKEN`. Measured on npm 11.17.0 with an
  isolated empty user and global config, a publication with only `NODE_AUTH_TOKEN` in the environment
  stops with `ENEEDAUTH` before any request is made. What npm does authenticate with is a credential
  scoped to the registry it is contacting, so `release-patch` configures the environment token for the
  registry the package publishes to — the registry npm itself selects, including a `@scope:registry`
  setting — under npm's own per-registry config key (`npm_config_//host/path/:_authToken`), the
  environment form of the npmrc entry that reaches the publication request as a bearer header.
- A credential the operator already scoped to that registry in npm's config is never overridden, and no
  other registry is touched. Config files are recognised by key only; a token value is never printed,
  written to a file, or placed on a command line.
- When no credential exists and the session cannot answer prompts (an agent or CI run), the release
  aborts before any mutation and names the sources to configure. An interactive `npm login` runs only
  when the session can answer it.

The publish response is what decides: `401` says the credential was refused, `403` says it may not
publish this package, and a `404` on the package `PUT` is ambiguous — the same 404 is what a revoked
token answers, so it cannot establish the token's package scope by itself.

## Resuming an interrupted release

A release can be interrupted after the commit and tag are pushed but before the publish succeeds — for example a flaky network or a registry hiccup on `npm publish`. Because the tag now exists but the version is not on npm, a normal release would refuse to continue (it will not skip an unpublished latest tag). Finish the exact tagged version with:

```sh
release-patch --resume
```

`--resume` publishes the **existing** latest annotated tag without bumping, committing or creating another tag. It syncs `master`, requires the tag to be an ancestor of current master history, and requires current master's package name/version to match the tagged release identity. It then binds the exact synced master commit and annotated tag object, creates an isolated detached Git worktree at that tag's commit, validates the tagged manifest and re-runs the dependency, build and dry-run gates there. Immediately before the atomic push and again before publication, it requires both worktree HEAD and the clean tree to remain at that exact tagged commit. The non-force atomic push uses the validated object IDs as sources for `refs/heads/master` and the release tag, so concurrent local ref movement cannot change what reaches `origin` and conflicting remote movement is still rejected. This keeps later master changes out of the package while publishing and verifying the exact tagged version. The temporary worktree is removed and the caller's original branch or detached checkout is restored after every success or failure. SIGINT and SIGTERM are deferred through that cleanup and then re-delivered to preserve signal termination semantics; an accompanying release or cleanup error is still reported. If the version is already published, `--resume` is a verified no-op. Resume cannot be combined with another release mode.

npm 12 defaults `allow-remote` to `none`, so a package whose own `package.json` pins a direct tarball URL fails that worktree install with `EALLOWREMOTE` before the build or the dry-run runs. The opt-in is invocation-scoped and reaches the isolated worktree because the helper runs `npm install` with `execSync`, which inherits the caller's environment: `npm_config_allow_remote=root npm run release:patch -- --resume`. `root` admits only the URLs the project's own `package.json` declares, which is exactly a pinned direct dependency, so the broader `all` is not needed. The helper adds no `--allow-remote` flag to its own commands, so every consumer keeps npm's defaults and opt in per invocation or per project `.npmrc`.

## Releasing through a protected default branch

When the repository's default branch is protected against direct pushes, `git push --atomic origin master v<version>` is refused before anything reaches `origin` or npm, and the bump can only land through a pull request. `--bump-branch` cuts that bump with the unchanged validation and preparation phases and never targets the default branch:

```sh
release-patch --bump-branch                            # default branch: release/v<version>
release-patch --bump-branch --branch release/2026-12-hotfix
```

The run performs the same preflight and gates as a normal release — clean-tree check, `master` sync, manifest validation, npm authentication, authoritative tag fetch, published-baseline confirmation, next-patch derivation, registry duplicate check, dependency install, version write, build, publish dry-run, the version-manifest commit, the stray-change guard, and the annotated tag — then pushes the prepared commit and its annotated tag atomically to `refs/heads/release/v<version>` and `refs/tags/v<version>`. `refs/heads/master` is never a push target, and `npm publish` never runs in this mode: the candidate is not merged yet, so publishing it would put an unmerged source on the registry. Local `master` returns to the exact commit it held before the bump, so the prepared commit reaches the default branch only through its pull request.

Finish the release after the pull request merges:

```sh
release-patch --resume
```

`--resume` is the existing exact-state recovery path. It syncs `master`, requires the annotated tag's commit to be an ancestor of current `master` — true only once the bump pull request has merged — requires `package.json` to match the tag, re-runs the dependency, build and dry-run gates inside an isolated detached worktree at the exact tagged commit, and publishes and verifies that tree. Because the merge already advanced `master`, the atomic push carries refs `origin` already holds and moves nothing.

Merge the bump with a merge commit, not a squash or a rebase: the annotated tag names the prepared commit, and a rewritten merge leaves that commit outside `master` history, where `--resume` correctly refuses it.

Merging and publishing are separate gates. `--resume` refuses to publish any source that is not already merged, but it reads no hosting-provider state: the merge itself must be admitted by that repository's required checks reporting a terminal success for the exact head being merged, and a provider's `mergeable: true` says nothing about them. [Gating the merge and the finish on required checks](#gating-the-merge-and-the-finish-on-required-checks) runs both gates in one command.

**Retrying is idempotent.** Rerunning the same `--bump-branch` invocation after the branch and tag already exist on origin reads back origin's exact branch head, annotated tag object and peeled commit, reports the prepared state, and mutates nothing — it never derives a second version, never moves a ref, and never publishes. It fails closed when origin's branch carries a different source than the tag, when the branch already exists at another commit, when the candidate version is already published, or when the tag's commit is already on `master` — in which case the correct next command is `--resume`. A push whose remote outcome is uncertain preserves the exact prepared commit and tag without force and directs the same invocation to be rerun after inspection.

## Gating the merge and the finish on required checks

`--finish-through-pr` is the owner flow for a protected default branch: it reads the candidate pull request's required-checks verdict at its exact live head, merges through the provider's normal endpoint only when that verdict passes, binds the merge readback to the tagged candidate, and then finishes exactly that merged source. One command, both gates.

```sh
release-patch --finish-through-pr 238
```

The mode needs `release-gate.json` in the package root, declaring the repository and the matrix the run is
not allowed to pass without:

```json
{
  "provider": "forgejo",
  "host": "forgejo.example.test",
  "owner": "diestoeckels",
  "repo": "velocious",
  "requiredContexts": ["TensorBuzz: Lint", "TensorBuzz: MariaDB (1/4)"],
  "tokenEnv": "RELEASE_PATCH_GATE_TOKEN"
}
```

`requiredContexts` must be non-empty: a missing required check is only detectable against a declared matrix,
so an empty declaration refuses instead of guessing. The bearer token is read from `tokenEnv` (default
`RELEASE_PATCH_GATE_TOKEN`) and is never printed.

In order, and with no mutation before any of it succeeds:

1. **The gate names this repository.** The declared host, owner and repo must equal the checkout's `origin`
   push URL, so a verdict read from another project can never authorize this release. Repository identity is
   host + owner + repository, never the transport endpoint: userinfo and the port are captured separately and
   normalized out of the host, so `ssh://git@host:2223/owner/repo.git` and `https://host/owner/repo.git` name
   the same repository. A transport port in `release-gate.json` would break the verdict reads instead of
   fixing them, because the gate queries the provider's API host.
2. **The verdict is one current generation covering the declared matrix.** Every declared context must have a
   newest row reporting a terminal success for that commit, and that row must belong to the single current
   generation the provider reported for the commit. A provider's `mergeable: true` is never a verdict; a
   missing, pending, failed or superseded row refuses, and so does a generation reported for a different
   commit. Rows are reduced to the newest per context, so a superseded cohort sitting next to the generation
   that decided the gate cannot be mistaken for the verdict, and a partial replacement generation cannot pass
   by inheriting the older generation's green rows. The generation identity comes from evidence the provider
   already publishes: every lane of one build generation links to the same generation page, so a row's target
   link with its query stripped is its generation, and a row the provider posted with no target link is judged
   on its own for the exact commit. Contexts outside the declared matrix are judged too, so a matrix that grew
   cannot pass on a partial tally.
3. **The candidate is the tagged head.** Exactly one annotated `vX.Y.Z` release tag must peel to that head;
   zero or several refuse. The candidate — tag, version, tagged commit and tag object — is carried through the
   finish transaction and re-proved at the finish worktree boundary and again immediately before publication,
   so a candidate superseded or moved while the finish runs stops the run with nothing published.
4. **The merge goes through the provider's documented endpoint, pinned to the gated head.** The pull request
   is re-read first and refuses if its head moved after the verdict, and the merge request itself uses that
   provider's own verb and expected-head field — `POST` with `{"Do": "merge", "head_commit_id": "<gated head>"}`
   for Forgejo, `PUT /repos/<owner>/<repo>/pulls/<number>/merge` with
   `{"merge_method": "merge", "sha": "<gated head>"}` for GitHub — so the provider decides at the moment of the
   merge rather than on an earlier read: a head that moves between the last read and the merge request is
   refused by the provider instead of merged. No privileged or forced path exists in this mode.
5. **The readback binds the publication to the gated source.** The reported merge commit must be an ancestor
   of `origin/master`; the annotated tag's commit must be an ancestor of that merge commit, so a squash or
   rebase that rewrote the tagged source refuses; `origin`'s tag ref must still peel to the gated commit;
   and the candidate must still be the latest annotated tag carrying the tag object the gate read, so a stale
   retry can never finish a different release.
6. **The finish publishes that exact tagged source.** It runs the same isolated detached-worktree
   transaction as `--resume` — install, build, publish dry-run, the tree-must-still-match-the-tag guards,
   publication and registry verification — with the gated candidate re-proved at both boundaries, and skips the
   default-branch push, because the merge already advanced it.

Nothing is cached between runs: every invocation re-reads the pull request and the current generation, so a
retry acts on the state the provider holds now, never on an earlier decision.

## Retiring a rejected candidate and cutting a fresh one

A bump can be prepared, repaired and finally rejected without ever publishing: the annotated tag exists, npm
has never held the version, and its bump branch now carries different source than the tag. Every other mode
refuses that state on purpose — `--bump-branch` treats the unpublished tag as the candidate an earlier run
prepared and refuses to derive a second version, and `--finish-through-pr` publishes only a tag that peels to
the pull request's live head. `--retire-candidate` is the successor that state needs:

```sh
release-patch --retire-candidate 248
```

It reads the candidate the way the other tag-derived modes do — synced `master`, validated manifest, origin's
authoritative tag set — and the candidate is the latest annotated `vX.Y.Z` tag. Every guard refuses before any
mutation:

- **The version is absent from npm.** A version npm holds is a shipped release, not a rejected candidate, and
  retiring it would rewrite the record of what was published.
- **The tagged commit never reached `master`.** If it did, the bump pull request merged and `--resume` is the
  finish step; preparing a fresh candidate there would race a release already in the default branch.
- **The pull request is unmerged and is the candidate's own bump pull request** (`release/v<version>`). A
  merged pull request, or one whose head branch carries different source, is not evidence about this tag.
- **The tag has not moved on origin while the provider read ran.** The annotated tag object and its peeled
  commit are read before the provider call and re-read from `origin` after it, so a candidate somebody else is
  acting on stops the run instead of being retired under it.

Then it prepares the next patch as a fresh immutable candidate exactly as `--bump-branch` does: its own commit,
its own annotated tag, one atomic push to its own `release/v<new version>` branch, never the default branch,
nothing published. The retired tag and commit stay exactly where they are and that version number is never
published again. The fresh candidate is finished only by its own pull request through `--finish-through-pr`, so
its own required checks at its own exact head gate its merge and its publication — a retired candidate can
never authorize a release.

## Bootstrapping an already-published no-tag package

Use this one-time mode when a package is already published on npm but its repository has never had a
semver release tag:

```sh
release-patch --bootstrap-published 0.0.16 --expected-git-head 407db4fab09a941984614167a1377f773531949c
```

Both values are mandatory. The version must be exact stable `X.Y.Z`; the expected Git head must be a
full 40-character lowercase SHA independently reviewed from authoritative package history. Run the
command from a clean `master` that can fast-forward to and then exactly equals `origin/master`.

Before changing release state, the helper fetches tags without pruning local state and fails unless
there are no local or remote stable semver tags. It then reads `version` and `gitHead` together from
npm for the exact package version and requires the registry values to match the supplied values. The
commit must exist locally, be an ancestor of the verified current master commit, and contain a
`package.json` whose name and version exactly match the current package and requested release.

After all checks pass, `release-patch` creates annotated `v<version>` at the authenticated historical
commit, pushes only that immutable tag object with a non-force exact refspec, verifies both the remote
tag object and its peeled commit, and creates a public, non-prerelease GitHub release with the exact
tag title. It never advances master or runs `npm publish` in this mode. Tagging current `HEAD` is wrong
when npm's immutable `gitHead` names an older commit: it would make the Git release claim different
source than the published artifact.

Recovery is rerunning the exact same command. If a tag push has an uncertain outcome, the exact local
tag is preserved. If the tag reached origin but GitHub release creation failed, the retry verifies the
tag and finishes the release. The one exact annotated target tag is accepted as resumable state only
when it still points to the authenticated commit; any other semver tag, moved/lightweight target tag,
or mismatched existing GitHub release blocks. A retry never republishes npm, rewrites or force-pushes
a tag, or edits/overwrites a release.

## Reconciling an untagged published baseline

Use this guarded package-owned mode when npm already contains the patch immediately after the latest annotated release tag, but that published patch has no tag:

```sh
release-patch --reconcile-published 0.5.10 --expected-git-head 161a8291ffd9c66f5bdb4cd13f18e97d37e0648e
```

Both arguments are mandatory: the version must be exact `X.Y.Z`, and the expected Git commit must be its full 40-character lowercase SHA reviewed from the package's authoritative history. npm's `gitHead` is publisher-supplied metadata, not an independent proof of provenance. The operator-supplied SHA is therefore the trust anchor: the command reads `version` and `gitHead` together from npm for that exact package version and requires the registry value to match the expected SHA byte-for-byte before trusting it. The SHA authenticates only the one version named in that invocation; it is never reused or inferred for another published version.

The command then fails closed unless all of the following are true:

- the requested version is exactly one patch after the latest annotated tag (or is the exact tag from a partially completed reconciliation);
- the preceding annotated tag is already published on npm, preserving the normal release invariant;
- npm returns that exact version and one full 40-character lowercase hexadecimal `gitHead`;
- npm's `gitHead` exactly matches the operator-supplied `--expected-git-head`;
- the commit exists after syncing `master` and fetching origin, and is an ancestor of authoritative `origin/master`;
- `package.json` at that commit has the same package name as current synced `master` and exactly the requested version;
- the baseline tag is absent, or is already the same annotated tag on that exact commit after an interrupted attempt; and
- the registry can unambiguously determine whether the following patch is published.

Only after every check succeeds does the command create and non-force-push the missing annotated baseline tag. If the following patch is definitely unpublished, it then runs the ordinary release transaction unchanged, deriving and publishing that patch. If the following patch is already published, the invocation is a historical-gap step: it returns successfully after pushing only the verified baseline tag, without installing dependencies, bumping a version, building, committing, creating a next tag or publishing. An ambiguous network, authentication or registry failure while checking the following patch blocks before the baseline tag is created or pushed.

For several consecutive published gaps, invoke the helper sequentially from oldest to newest. Each invocation must name that version's independently reviewed SHA:

```sh
release-patch --reconcile-published 0.5.10 --expected-git-head 161a8291ffd9c66f5bdb4cd13f18e97d37e0648e
release-patch --reconcile-published 0.5.11 --expected-git-head 2b6c9c887eab9480d485d46f67e536c96c42717a
release-patch --reconcile-published 0.5.12 --expected-git-head 3f15b81af404ef0fdcb60bca7682353c89438869
```

If `0.5.11` and `0.5.12` are already published but `0.5.13` is not, the first two commands each push only one historical baseline tag. The third pushes `v0.5.12` and then releases `0.5.13`. Do not manually create missing tags or reuse one version's expected SHA for another version.

Recovery is rerunning the exact same helper invocation. If baseline tag creation fails, nothing was pushed and no release commit was made. If its push fails, an exact local tag may remain; the retry re-fetches authoritative tags and recreates or accepts only the verified exact tag. After the baseline tag is pushed, any failure during dependency installation, versioning, build, dry-run, commit, or release-tag creation automatically restores the clean pre-release `master`, removes the unpushed release tag and non-ignored files created by the attempt, and reports that the same invocation is safe to retry. Lifecycle scripts may still have external side effects that Git cannot undo. An atomic-push error has an ambiguous remote outcome, so the exact clean release commit/tag are preserved and recovery uses the printed `release-patch --resume` instruction instead of bumping again. Publishing or verification failures after a successful push use that same resume path.

## Bootstrapping a brand-new package

The next version is always derived from the latest **published** annotated tag, so a brand-new package needs one published tag to start from. Create an annotated tag that matches `package.json` and the current `HEAD`, then publish that initial version with `--resume`:

```sh
git tag -a v0.0.0 -m v0.0.0   # package.json version must be 0.0.0 and HEAD must be the tagged commit
release-patch --resume        # pushes the tag and publishes v0.0.0
```

From then on, ordinary `release-patch` runs derive each next patch from the published tag.

## Install

```sh
npm install --save-dev release-patch
```

## Usage

Add a script to your `package.json`:

```json
{
  "scripts": {
    "release:patch": "release-patch"
  }
}
```

Then cut a release:

```sh
npm run release:patch
```

You can also run it ad hoc without adding a script:

```sh
npx release-patch
```

When the repository's default branch is protected, prepare the bump on a release branch and finish it after its pull request merges — see [Releasing through a protected default branch](#releasing-through-a-protected-default-branch). `release-patch --finish-through-pr <number>` gates the merge and the finish on that repository's required checks in one command — see [Gating the merge and the finish on required checks](#gating-the-merge-and-the-finish-on-required-checks). When a prepared candidate was rejected and never published, `release-patch --retire-candidate <number>` leaves it exactly as recorded and cuts a fresh candidate — see [Retiring a rejected candidate and cutting a fresh one](#retiring-a-rejected-candidate-and-cutting-a-fresh-one).

## Requirements

- The package is a git repository with a `master` branch and an `origin` remote, and a clean working tree (no uncommitted changes) when you run the release.
- `package.json` declares a `name` that npm accepts (validated with `validate-npm-package-name`) and is not marked `"private": true`.
- At least one **annotated** release tag in `vX.Y.Z` form exists (for example `v1.0.0`), and that latest tag is published on npm. Lightweight tags are ignored. This published tag is the source of truth for the current released version. To bootstrap a brand-new package, see [Bootstrapping a brand-new package](#bootstrapping-a-brand-new-package).
- An already-published package with no release tags instead uses [the guarded published-baseline bootstrap](#bootstrapping-an-already-published-no-tag-package), which also requires authenticated GitHub CLI access to create the matching GitHub release.
- You have publish rights to the package on npm.

## License

ISC
