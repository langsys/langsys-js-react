// Stand-ins for what the release scripts (SDK spec REL-1, REL-2) reach: npm, Mattermost behind
// curl, and GitHub behind gh, installed on a PATH of their own so nothing reaches the
// registry, Mattermost or GitHub. Each keeps what it was asked in the directory FAKE_DIR names.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect } from 'vitest';
import { parse } from 'yaml';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name as string;
export const REPO = 'langsys/langsys-js-react';

// The three repository secrets, as a release run gets them here.
export const SECRETS = {
    MATTERMOST_BASE_URL: 'https://chat.example.test/base-url-not-to-print/api/v4',
    MATTERMOST_BOT_TOKEN: 'bot-token-not-to-print',
    MATTERMOST_BOT_CHANNEL_ID: 'channel-id-not-to-print',
};
export type SecretName = keyof typeof SECRETS;
export const NAMES = Object.keys(SECRETS) as SecretName[];
export const NOT_TO_PRINT = /not-to-print|chat\.example\.test/;

const STANDINS: Record<string, string> = {
    // npm, answering only the calls a release run makes, as npm answers them, and refusing every
    // other one (exit 2). Every read names this package and asks the registry, not npm's cache
    // (--prefer-online); a read of another package is npm's E404.
    // `npm view <package>@<version> version …`: the version when it is listed, npm's E404
    // otherwise (on stdout too with --json). `npm view <package> versions --json …`: the versions
    // listed, as npm answers. Listed are FAKE_NPM_LISTED (space-separated) and every version
    // published here. With FAKE_NPM_HANG a read never answers, with FAKE_NPM_DOWN it fails with
    // no E404, and with FAKE_NPM_UNKNOWN the package is one npm does not know.
    // `npm pkg set version=X` writes package.json, and `npm publish --provenance` records the
    // version package.json holds in $FAKE_DIR/published, or fails with FAKE_NPM_PUBLISH_FAIL.
    // `npm install -g npm@latest` and `npm ci` do nothing.
    npm: `#!/bin/bash
echo "$*" >> "$FAKE_DIR/npm.log"
json="" online=""
for a in "$@"; do
    case "$a" in
        --json) json=1 ;;
        --prefer-online) online=1 ;;
    esac
done
e404() {
    [ -n "$json" ] && printf '{"error":{"code":"E404","summary":"No match found for version %s"}}\\n' "$1"
    echo "npm error 404 No match found for version $1" >&2
    exit 1
}
case "$1" in
    view)
        [ -n "$online" ] || exit 2
        [ -n "$FAKE_NPM_HANG" ] && exec sleep 60
        if [ -n "$FAKE_NPM_DOWN" ]; then
            [ -n "$json" ] && echo '{"error":{"code":"ETIMEDOUT","summary":"request timed out"}}'
            exit 1
        fi
        name="\${2%%@*}"
        listed="$FAKE_NPM_LISTED $(cat "$FAKE_DIR/published" 2>/dev/null | tr '\\n' ' ')"
        if [ "$3" = versions ]; then
            { [ "$2" = "$name" ] && [ -n "$json" ]; } || exit 2
            { [ "$name" = '${PACKAGE}' ] && [ -z "$FAKE_NPM_UNKNOWN" ]; } || e404 "$2"
            # As npm answers: a list, or the version alone when there is one.
            set -- $listed
            case $# in
                0) echo '[]' ;;
                1) printf '"%s"\\n' "$1" ;;
                *) printf '%s\\n' "$@" | jq -R . | jq -cs . ;;
            esac
            exit 0
        fi
        { [ "$3" = version ] && [ "$2" != "$name" ]; } || exit 2
        version="\${2#*@}"
        [ "$name" = '${PACKAGE}' ] || e404 "$version"
        case " $listed " in
            *" $version "*)
                if [ -n "$json" ]; then printf '"%s"\\n' "$version"; else printf '%s\\n' "$version"; fi
                exit 0
                ;;
        esac
        e404 "$version"
        ;;
    pkg)
        [ $# -eq 3 ] && [ "$2" = set ] || exit 2
        case "$3" in version=?*) ;; *) exit 2 ;; esac
        jq --arg v "\${3#version=}" '.version = $v' package.json > package.json.next && mv package.json.next package.json
        ;;
    publish)
        [ "$*" = 'publish --provenance' ] || exit 2
        [ -n "$FAKE_NPM_PUBLISH_FAIL" ] && { echo "npm error publish failed" >&2; exit 1; }
        jq -r .version package.json >> "$FAKE_DIR/published"
        ;;
    install | ci)
        [ "$*" = 'install -g npm@latest' ] || [ "$*" = ci ] || exit 2
        ;;
    *) exit 2 ;;
esac
`,
    // A stand-in Mattermost behind curl. It answers 201 only to POST <FAKE_MM_BASE>/posts with
    // the bearer token, Content-Type: application/json and a body of exactly channel_id (the
    // channel) and message, and refuses anything else. Like curl, it writes the response body
    // to stdout unless -o sends it elsewhere, then what -w asks for (here only %{http_code}).
    // It keeps curl's arguments, the headers (from a -H @file too) and each body it accepts; on
    // FAKE_CURL_EXIT it names the host on stderr, as curl does when nothing listens.
    curl: `#!/bin/bash
: > "$FAKE_DIR/curl.headers"
printf '%s\\n' "$@" > "$FAKE_DIR/curl.args"
prev="" method=GET url="" out="" write=""
for a in "$@"; do
    case "$prev" in
        -H) case "$a" in
                @*) cat "\${a#@}" >> "$FAKE_DIR/curl.headers" ;;
                *) printf '%s\\n' "$a" >> "$FAKE_DIR/curl.headers" ;;
            esac ;;
        -X) method="$a" ;;
        -o) out="$a" ;;
        -w) write="$a" ;;
    esac
    case "$a" in http*) url="$a" ;; esac
    prev="$a"
done
body="$(cat)"
answer() {
    if [ -z "$out" ] || [ "$out" = - ]; then printf '{"id":"post-id","channel_id":"%s","message":"…"}' "$FAKE_MM_CHANNEL"; fi
    [ "$write" = '%{http_code}' ] && printf '%s' "$1"
    exit 0
}
if [ -n "$FAKE_CURL_EXIT" ]; then
    echo "curl: (6) Could not resolve host: \${url#*://}" >&2
    [ "$write" = '%{http_code}' ] && printf '000'
    exit "$FAKE_CURL_EXIT"
fi
[ -n "$FAKE_MM_STATUS" ] && answer "$FAKE_MM_STATUS"
{ [ "$method" = POST ] && [ "$url" = "$FAKE_MM_BASE/posts" ]; } || answer 404
grep -qx "Authorization: Bearer $FAKE_MM_TOKEN" "$FAKE_DIR/curl.headers" || answer 401
grep -qx 'Content-Type: application/json' "$FAKE_DIR/curl.headers" || answer 415
jq -e --arg c "$FAKE_MM_CHANNEL" 'keys == ["channel_id", "message"] and .channel_id == $c and (.message | type) == "string"' \\
    <<<"$body" >/dev/null 2>&1 || answer 400
printf '%s\\n' "$body" >> "$FAKE_DIR/posts.jsonl"
answer 201
`,
    // gh, answering only the calls a release run makes, with a token (GH_TOKEN), as gh in a
    // workflow needs, and refusing every other one (exit 2).
    // `gh api --paginate --slurp repos/<this repo>/commits/<sha>/pulls`: the pull requests GitHub
    // lists for the commit, as one slurped page: $FAKE_DIR/pulls/<sha>.json (a JSON array) when
    // a test wrote one, [] for any other commit of the repository, GitHub's 422 for a commit it
    // lacks, and a 502 with FAKE_GH_PULLS_DOWN. Each lookup's sha goes to $FAKE_DIR/pull-lookups.
    // `gh api repos/<this repo>/actions/runs/<GITHUB_RUN_ID>`: the file FAKE_GH_RUN_FILE names,
    // else the run with run_started_at FAKE_GH_RUN_STARTED, else GitHub's 404.
    // `gh api repos/<this repo>/releases/tags/<tag>` (or `…/releases/latest`): the file
    // FAKE_GH_RELEASE_FILE names; else, for a release made here, the release with its notes;
    // else, or with FAKE_GH_MISSING, or for any other path, GitHub's 404 and a failure.
    // `gh release view <tag> --json tagName` succeeds for a release made here.
    // `gh release create <vX.Y.Z> --verify-tag --target <commit> --title <tag> --notes-file <file>
    // --latest=<true|false>`, in any order, makes one, keeping its arguments and its notes, once
    // origin holds the tag, as --verify-tag requires.
    gh: `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_DIR/gh.log"
if [ -z "$GH_TOKEN" ]; then
    echo 'gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable.' >&2
    exit 4
fi
not_found() {
    echo '{"message":"Not Found","status":"404"}'
    exit 1
}
case "$1 $2" in
    "api --paginate")
        [ $# -eq 4 ] && [ "$3" = --slurp ] || exit 2
        case "$4" in
            'repos/${REPO}/commits/'*/pulls) sha="\${4#repos/${REPO}/commits/}"; sha="\${sha%/pulls}" ;;
            *) exit 2 ;;
        esac
        [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
        echo "$sha" >> "$FAKE_DIR/pull-lookups"
        if [ -n "$FAKE_GH_PULLS_DOWN" ]; then
            echo '{"message":"Server Error","status":"502"}'
            echo 'gh: Server Error (HTTP 502)' >&2
            exit 1
        fi
        if [ -f "$FAKE_DIR/pulls/$sha.json" ]; then
            jq -c '[.]' "$FAKE_DIR/pulls/$sha.json"
            exit 0
        fi
        if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
            printf '{"message":"No commit found for SHA: %s","status":"422"}\\n' "$sha"
            echo "gh: No commit found for SHA: $sha (HTTP 422)" >&2
            exit 1
        fi
        echo '[[]]'
        ;;
    "api repos/${REPO}/actions/runs/"*)
        [ $# -eq 2 ] && [ "\${2##*/}" = "$GITHUB_RUN_ID" ] || not_found
        if [ -n "$FAKE_GH_RUN_FILE" ]; then
            cat "$FAKE_GH_RUN_FILE"
            exit 0
        fi
        [ -n "$FAKE_GH_RUN_STARTED" ] || not_found
        jq -n --arg id "$GITHUB_RUN_ID" --arg at "$FAKE_GH_RUN_STARTED" \\
            '{id: ($id | tonumber), status: "in_progress", run_started_at: $at}'
        ;;
    "api "*)
        [ $# -eq 2 ] || exit 2
        case "$2" in
            'repos/${REPO}/releases/tags/'v?*) tag="\${2##*/releases/tags/}" ;;
            'repos/${REPO}/releases/latest') tag="" ;;
            *) not_found ;;
        esac
        [ -n "$FAKE_GH_MISSING" ] && not_found
        if [ -n "$FAKE_GH_RELEASE_FILE" ]; then
            cat "$FAKE_GH_RELEASE_FILE"
            exit 0
        fi
        if [ -n "$tag" ] && grep -qxF -- "$tag" "$FAKE_DIR/releases" 2>/dev/null; then
            jq -n --arg tag "$tag" --rawfile body "$FAKE_DIR/notes-$tag" '{tag_name: $tag, body: $body}'
            exit 0
        fi
        not_found
        ;;
    "release view")
        [ $# -eq 5 ] && [ "$4" = --json ] && [ "$5" = tagName ] || exit 2
        grep -qxF -- "$3" "$FAKE_DIR/releases" 2>/dev/null || { echo "release not found" >&2; exit 1; }
        jq -n --arg tag "$3" '{tagName: $tag}'
        ;;
    "release create")
        tag="$3"
        [[ "$tag" =~ ^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$ ]] || exit 2
        shift 3
        verify="" target="" title="" notes="" latest=""
        while [ $# -gt 0 ]; do
            case "$1" in
                --verify-tag) verify=1 ;;
                --target) target="$2"; shift ;;
                --title) title="$2"; shift ;;
                --notes-file) notes="$2"; shift ;;
                --latest=true | --latest=false) latest="$1" ;;
                *) exit 2 ;;
            esac
            shift
        done
        [ -n "$verify" ] && [[ "$target" =~ ^[0-9a-f]{40}$ ]] && [ "$title" = "$tag" ] && [ -f "$notes" ] && [ -n "$latest" ] || exit 2
        git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1 || {
            echo "tag $tag doesn't exist in the remote repository" >&2
            exit 1
        }
        printf '%s\\n' release create "$tag" --verify-tag --target "$target" --title "$title" --notes-file "$notes" "$latest" > "$FAKE_DIR/release-create.args"
        cp "$notes" "$FAKE_DIR/notes-$tag"
        echo "$tag" >> "$FAKE_DIR/releases"
        ;;
    *) exit 2 ;;
esac
`,
};

let written: string | undefined;
afterAll(() => {
    if (written) rmSync(written, { recursive: true, force: true });
});

/**
 * The stand-ins, written once per test file and each run once. macOS checks an executable file the
 * first time it runs, which takes up to seconds, longer than the limits the scripts' timing tests
 * hold them to; a link to a file that has run starts at once.
 */
function writtenStandins(): string {
    if (written) return written;
    const at = mkdtempSync(join(tmpdir(), 'release-standins-'));
    for (const [name, text] of Object.entries(STANDINS)) {
        writeFileSync(join(at, name), text, { mode: 0o755 });
        spawnSync(join(at, name), ['--version'], { env: { FAKE_DIR: at } });
    }
    return (written = at);
}

/** Links the stand-ins into `<dir>/bin` and returns that directory. */
export function standins(dir: string): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const name of Object.keys(STANDINS)) symlinkSync(join(writtenStandins(), name), join(bin, name));
    return bin;
}

/**
 * The announcement of `version` (SDK spec REL-1), laid out as the Langsys API's deploy notice:
 * the heading, the facts as code-labelled lines, then the notes under **Changes:**, which empty
 * notes leave out. `duration` is the Duration line's value, or a pattern's source for it.
 */
export function announcement(version: string, notes = '', duration?: string): string {
    return (
        `##### ${PACKAGE} - :rocket: Release v${version} successful\n` +
        `\`Version\` ${version}\n` +
        (duration === undefined ? '' : `\`Duration\` ${duration}s\n`) +
        `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/${version})\n` +
        `\`Release notes\` [GitHub](https://github.com/${REPO}/releases/tag/v${version})` +
        (notes === '' ? '' : `\n\n**Changes:**\n${notes}`)
    );
}

/** The notice of a failed release run, `version` once the run has one. */
export function failureNotice(version: string, job: string, run: string, duration?: string): string {
    return (
        `##### ${PACKAGE} - :rotating_light: Release ${version ? `v${version} ` : ''}failed\n` +
        (version ? `\`Version\` ${version}\n` : '') +
        `\`Failed at\` ${job}\n` +
        `\`Run\` [${run}](https://github.com/${REPO}/actions/runs/${run})` +
        (duration === undefined ? '' : `\n\`Duration\` ${duration}s`)
    );
}

/** The bodies the stand-in Mattermost accepted. */
export function posts(dir: string): { channel_id: string; message: string }[] {
    const file = join(dir, 'posts.jsonl');
    return existsSync(file)
        ? readFileSync(file, 'utf8')
              .trimEnd()
              .split('\n')
              .map((l) => JSON.parse(l))
        : [];
}

export interface Step {
    name?: string;
    id?: string;
    uses?: string;
    run?: string;
    if?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
    'continue-on-error'?: boolean;
    'timeout-minutes'?: number;
}

export function workflow(file: string) {
    return parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8'));
}

/**
 * A step's env as the runner gives it: `${{ secrets.X }}` is the secret's value here,
 * `${{ secrets.X != '' }}` is 'true' or 'false' as `present` says, `values` gives any other
 * expression, and one it does not name is refused, so one holding the notes cannot slip in.
 */
export function runnerEnv(
    env: Record<string, string>,
    values: Record<string, string> = {},
    present: SecretName[] = NAMES
): Record<string, string> {
    const evaluate = (k: string, expression: string): string => {
        const secret = /^secrets\.(\w+)$/.exec(expression)?.[1] as SecretName | undefined;
        if (secret && secret in SECRETS) return SECRETS[secret];
        const set = /^secrets\.(\w+) != ''$/.exec(expression)?.[1] as SecretName | undefined;
        if (set && set in SECRETS) return String(present.includes(set));
        expect(Object.keys(values), `${k}: \${{ ${expression} }} is an expression the test knows`).toContain(
            expression
        );
        return values[expression];
    };
    return Object.fromEntries(
        Object.entries(env).map(([k, v]) => [
            k,
            String(v).replace(/\$\{\{ (.+?) \}\}/g, (_, e: string) => evaluate(k, e)),
        ])
    );
}
