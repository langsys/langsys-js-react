# Releasing langsys-js-react

Every merge to `main` is a release (SDK spec REL-2). `.github/workflows/publish.yml` releases it once the tests pass: it works out the version from the merge's markers, publishes to npm through trusted publishing, tags the merge, makes the GitHub release, and announces the release in the Langsys Logs channel in Mattermost (SDK spec REL-1). Nobody publishes from a laptop, and no npm token exists anywhere.

## Choosing the version

The version comes from markers on the merge, the same ones the Langsys API's deploy reads. Write them on the last line of the pull request's description, a line holding nothing but markers:

| Marker | What the merge releases |
|---|---|
| none, or `[bump:patch]` | a patch of the last version |
| `[bump:minor]` | a minor version |
| `[bump:major]` | a major version |
| `[version:X.Y.Z]` | exactly `X.Y.Z` |
| `[bump:none]` | nothing: the merge reaches `main` unreleased, and the next release takes it in |

- **A marker counts only on a directive line**, a line of nothing but `[…]` markers and whitespace (`[bump:minor] [deploy_summary]`), on the subject line or in the text below it. One named in a sentence is never read. A merge's subject is the pull request's title followed by ` (#<number>)`, so a title is never a directive line, even one made only of markers. A marker line inside a fenced code block counts too, as the Langsys API's deploy reads it, so an example in a description names a marker in a sentence or in backticks.
- **A merge is read through its pull request.** GitHub writes the description into the merge commit wrapped at 72 characters, which can break a bullet or leave a marker named in a sentence alone on a line. So the run reads a merge's text as its pull request's description as it stands when the run reads it, carriage returns removed, found by asking GitHub which pull request has that merge commit; an edit made after the merge is what the release reads. A commit no pull request merged, a direct push included, is read as its body. Only a commit whose body holds a directive line is looked up, and a lookup that fails fails the run before anything is published.
- **Keep a directive line within 72 characters** (code points, its indentation counted): GitHub's wrap would split a longer one in the merge commit, so the pull request's dry run fails on it. Put the markers on two lines.
- **The merge decides.** Its own markers decide; only when they hold no version marker do the markers of the commits it brings since the last version count, with `[bump:none]` taken out of them. Among the markers read, `[version:X.Y.Z]` comes first, then `[bump:none]`, then major, minor and patch.
- **The last version** is the highest `vX.Y.Z` tag in the repository. A new version must be above it and above every version npm lists.
- **Every version is a plain `X.Y.Z`**, released from `main`: there are no pre-releases and no releases on an older line. Any other `[version:…]` or `[bump:…]`, in any letter case or with spaces inside its brackets (`[version:2.0.0-beta.1]`, `[version:2.03.0]`, `[bump:minro]`, `[Bump:Minor]`, `[ bump:minor]`), two different `[version:…]` markers among the lines read, or a version that is not above the last one, fails the run before anything is published.
- **A choice, not a computation, until a version is released on a merge.** While the last version tag is on a commit without `_dev_/release-plan.mjs`, a version released before release on merge, or with no version tag at all, every merge carries `[version:X.Y.Z]` or `[bump:none]` on a directive line, or its run fails before anything is published: `main` can hold changes since that tag that a computed version would misname. The first merge that releases tags a commit holding the script, and from then on the markers version each merge as above.

Other markers on a directive line of the merge:

- **`[deploy_summary]`**: the release notes are the pull request's description, without its marker lines. Without it, the notes list the subjects of the commits since the last version, newest first, at most 15, leaving out merge commits and commits with `[skip changelog]` on a directive line.
- **`[skip notification]`**: the release is not announced in Langsys Logs, unless `[notify]` stands beside it. A failed release is announced whatever the markers say.

**Every pull request shows what its merge would release.** The "What this merge would release" job reads the pull request as GitHub will write the merge (the subject `<title> (#<number>)`, the text its description) and prints the version and the notes, publishing nothing, and runs again whenever the description is edited, so a wrong marker shows before the merge.

**Merge with a merge commit.** The repository merges only that way, titled and written as the pull request (`PR_TITLE` and `PR_BODY`), with squash and rebase merging off, so the description and its markers reach `main`. A merge whose message holds `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]` starts no workflow, and the next merge's run releases it.

**To ship several changes together**, merge each with `[bump:none]`, then release them with the merge that carries the marker for the lot.

## What a release run does

1. **The tests:** `publish.yml` calls `ci.yml` (`npm ci`, typecheck, `npm test`), and releases only when they pass. On its own, `ci.yml` runs for pull requests and for pushes to other branches.
2. **The version and notes:** `_dev_/release-plan.mjs` reads the markers and writes the notes to a file.
3. **The publish, the tag and the release:** `_dev_/release-publish.sh` writes the version into `package.json` for the build, runs `npm publish --provenance`, then pushes the tag `vX.Y.Z` on the merge and makes the GitHub release from the notes file. The tag follows the publish, so a publish that fails leaves the version free for the next run. Nothing is committed: `main`'s `package.json` says `0.0.0`, and the version lives in its tag.
4. **The announcement:** `_dev_/announce-release.sh` reads the release back from GitHub and posts it to Langsys Logs once npm lists the version (below).

Merges release one at a time, in the order they reached `main`: every push's run, its tests included, waits in the concurrency group `release` with `queue: max`, which never cancels a run, so each merge is released by its own run, counting from the tag the run before it pushed. A pull request's run is in a group of its own and never waits there. A run whose merge a later release already holds (a re-run of an old merge's run) releases nothing and finishes green.

A run that fails, from its tests to its GitHub release, posts `##### langsys-js-react - :rotating_light: Release vX.Y.Z failed` to Langsys Logs (`Release failed` before the run has its version), then the version, the job that failed (`Failed at`), a link to the run and its duration. A merge carrying `[bump:none]`, read as the release reads it, posts none; when GitHub cannot say what the merge's description holds, the notice posts.

The GitHub releases are the changelog. `CHANGELOG.md` keeps the versions up to 0.7.0 and points to them.

## Re-running a release

A merge whose tag exists is released again as that version, whatever version its markers name: re-running its run publishes only what npm lacks, makes the GitHub release only if the tag has none, and announces the release again, unless HEAD carries `[skip notification]` without `[notify]`. So an announcement that failed goes out by re-running the run. A re-run never publishes a version below the highest npm lists, which only a tag pushed by hand can call for: npm publishes such a version only under another dist-tag, so that run fails before its publish.

A run that published but failed before it pushed its tag leaves the version on npm with no tag, and a later merge's run that counts to the same version fails on it. Push the tag on that run's merge by hand (`git tag vX.Y.Z <merge> && git push origin vX.Y.Z`), re-run that run, which makes the release and announces it, then re-run the later merges' failed runs.

## The Langsys Logs announcement

The message is laid out as the Langsys API's deploy notice is:

```
##### langsys-js-react - :rocket: Release vX.Y.Z successful
`Version` X.Y.Z
`Duration` <seconds>s
`Registry` [npm](<the version on npm>)
`Release notes` [GitHub](<the GitHub release>)

**Changes:**
<the release notes, cut at 3,000 code points>
```

The duration is the whole seconds from the run's start, which the job reads from GitHub (`actions: read`); when it cannot be read the line is left out. Empty notes leave out the blank line and `**Changes:**`, so the post ends at `Release notes`. The notes come last, so a code block or list the cut leaves open runs to the end of the post and holds only notes. The post waits for npm to list the new version, for up to five minutes, then goes out with a warning. It goes to Mattermost's `POST /posts` as the `langsys` bot, with the repository secrets `MATTERMOST_BASE_URL` (ending in `/api/v4`), `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`, which reach the script only through the step's environment and are never printed; the token reaches curl in a header file, not as an argument. The step has `continue-on-error` and a 10-minute limit, so an announcement that fails or hangs leaves a warning and never fails the release.

So that such a warning is not the first sign of trouble, `.github/workflows/release-post-dry-run.yml` runs the same script as a dry run on every push and pull request, for the latest release, and on a manual run (Actions → "Langsys Logs post (dry run)" → Run workflow) for the tag given, and prints the notice a failed run posts too. It prints each payload with the channel shown as `<MATTERMOST_BOT_CHANNEL_ID>`, posts nothing, fails when it cannot build a payload, and warns when any of the three secrets is missing; it is handed only whether each is set. To print a release's announcement locally, with `gh` signed in:

```bash
DRY_RUN=1 _dev_/announce-release.sh vX.Y.Z
```

## Trusted publishing

The three trust-handshake strings must stay in sync, or the publish fails:

- GitHub Environment name: `npm-publish`, whose deployment rules let `main` deploy (it has none today; one limited to tags would refuse every release)
- npm trusted publisher config: Environment `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish` on the release job

## Tests

`npm test` runs both halves against stand-ins for npm, curl (a stand-in Mattermost) and gh. `src/release.test.ts` builds git histories with a bare repository as origin and runs `release-plan.mjs` and `release-publish.sh` on them, then the release job's and the failure notice's steps as the runner runs them. Its merges hold their descriptions wrapped as GitHub wraps them; `src/test-helpers/github-wraps` holds two real pairs of a description and the merge commit GitHub wrote from it, which the wrap reproduces. `src/release-post.test.ts` runs the announcement and renders messages as Mattermost does, with its fork of marked and with commonmark.js, which the mobile apps' fork builds on, to check that the links stay links wherever the cut falls.

## Security notes

- Never commit sensitive credentials.
- Publishing is trusted publishing (OIDC) only; no long-lived npm token exists.
- Commit messages and pull request descriptions reach the scripts through git, the event file and GitHub's API, never through a workflow expression, so their text never runs as part of a step.
