# Publishing Guide for langsys-js-react

This project includes an automated publishing script to streamline the release process.

## Prerequisites

Before using the publishing scripts, ensure you have:

1. **GitHub CLI (gh)** installed - [Installation guide](https://cli.github.com/)
2. **npm**: no authentication; CI publishes through trusted publishing (see below)
3. **Git** configured with push access to the repository
4. You are on the `main` branch with unpushed commits ready to release

> `langsys-js-typescript` is a published semver range in `package.json`, and the lockfile resolves it from registry.npmjs.org. A `file:` link or `npm link` is never committed (see `CLAUDE.md`, "Local development setup").

## Publishing Script

```bash
npm run release
# or
./_dev_/publish.sh
```

## What the Script Does

The publishing script automates the entire release process:

1. **Verify Prerequisites**
   - Check GitHub CLI is installed and authenticated
   - Verify you're on the main branch
   - Ensure there are unpushed commits to release

2. **Version Management**
   - Display current version
   - Prompt for new version (with suggestion)
   - Validate version format
   - Check version doesn't already exist

3. **Build and Test**
   - Update version in package.json
   - Run `npm install` to update package-lock.json
   - Run `npm run build` to verify everything compiles

4. **Git Operations**
   - Amend the last commit with the version bump
   - Push to origin
   - Create and push git tag

5. **Release Creation**
   - Create the GitHub release, its notes an install command, the commits since the last version and a link to the full diff
   - The `release: published` event triggers the npm publish workflow

6. **Error Handling**
   - Comprehensive error checking at each step
   - Automatic rollback option if something fails

## Version Format

Versions must follow semantic versioning:
- Format: `x.y.z` or `x.y.z-tag`
- Examples: `1.2.3`, `2.0.0-beta.1`

## How publishing actually happens (trusted publishing)

The local script **does not** run `npm publish`. Creating the GitHub Release fires `.github/workflows/publish.yml`, which runs `npm ci` → `npm run typecheck` → `npm test` → `npm run build` → `npm publish --provenance` inside the `npm-publish` GitHub Environment using OIDC. No long-lived npm token is stored anywhere.

The same run then announces the release in the Langsys Logs channel in Mattermost as the `langsys` bot, with `_dev_/announce-release.sh` (SDK spec REL-1), once npm lists the new version, or when its five-minute window for that ends, with a warning. The message is the package and version (marked as a pre-release when the version has a semver pre-release part; neither GitHub's pre-release flag nor an npm dist-tag decides it), then links to the version on npm and to the release, then the release notes cut at 3,000 code points. The notes come last, so a code block or list the cut leaves open runs to the end of the post and holds only notes. It goes to Mattermost's `POST /posts` with the repository secrets `MATTERMOST_BASE_URL` (ending in `/api/v4`), `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`, which reach the script only through the step's environment and are never printed; the token reaches curl in a header file, not as an argument. An announcement that cannot be posted leaves a warning on the run and never fails the release.

So that such a warning is not the first sign of trouble, `.github/workflows/release-post-dry-run.yml` runs the same script as a dry run on every push and pull request, for the latest release, and on a manual run (Actions → "Langsys Logs post (dry run)" → Run workflow) for the tag given. It prints the payload it would send, with the channel shown as `<MATTERMOST_BOT_CHANNEL_ID>`, posts nothing, fails when it cannot build a payload, and warns when any of the three secrets is missing; it is handed only whether each is set. `src/release-post.test.ts`, in `npm test`, runs the script and both workflows' steps against stand-ins for npm, curl and gh, and renders messages as Mattermost does, with its fork of marked and with commonmark.js, which the mobile apps' fork builds on, to check that the links stay links wherever the cut falls. To print a release's announcement locally:

```bash
gh api repos/langsys/langsys-js-react/releases/tags/vX.Y.Z | jq '{release: .}' > event.json
DRY_RUN=1 _dev_/announce-release.sh event.json
```

The three trust-handshake strings must stay in sync:
- GitHub Environment name: `npm-publish`
- npm trusted publisher config: Environment `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish`

## Manual Publishing (fallback)

```bash
git checkout main && git status
# bump "version" in package.json
npm install
npm run build
git add package.json package-lock.json
git commit -m "chore: bump version to x.y.z"
git push origin main
git tag -a vx.y.z -m "Release vx.y.z"
git push origin vx.y.z
gh release create vx.y.z --title "vx.y.z" --notes "Release notes here"
# CI publishes it and posts it to Langsys Logs; there is no npm token to publish from here
```

## Troubleshooting

### GitHub CLI Not Found
Install the GitHub CLI from https://cli.github.com/

### Permission Denied (script not executable)
```bash
chmod +x _dev_/publish.sh
```

### Rollback Failed
```bash
git reset --hard HEAD~1
git tag -d vx.y.z
git push origin :refs/tags/vx.y.z
```

## Security Notes

- Never commit sensitive credentials.
- Prefer trusted publishing (OIDC) over long-lived npm tokens.
- Use GitHub's built-in secrets/environments for CI/CD automation.
