// The Langsys Logs announcement (SDK spec REL-1): `_dev_/announce-release.sh`, and how
// `.github/workflows/publish.yml` and `release-post-dry-run.yml` run it. The script runs
// with `npm`, `curl` and `gh` replaced by stand-ins on PATH, so nothing here reaches the
// registry, Mattermost or GitHub; the curl stand-in is a stand-in Mattermost, answering 201
// only to the request REL-1 describes. The workflow steps run as the runner runs them: their
// own `run` text, under `bash -e`, with the env the workflow gives them.
import { HtmlRenderer, Parser } from 'commonmark';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name as string;
const REPO = 'langsys/langsys-js-react';
const ZW = '​';

// The three repository secrets, as a release run gets them here.
const SECRETS = {
    MATTERMOST_BASE_URL: 'https://chat.example.test/base-url-not-to-print/api/v4',
    MATTERMOST_BOT_TOKEN: 'bot-token-not-to-print',
    MATTERMOST_BOT_CHANNEL_ID: 'channel-id-not-to-print',
};
type SecretName = keyof typeof SECRETS;
const NAMES = Object.keys(SECRETS) as SecretName[];
const NOT_TO_PRINT = /not-to-print|chat\.example\.test/;
// The longest the post itself may take, in seconds.
const POST_LIMIT = 30;

// Each case runs the script, some through a wait for npm: room for a slow runner, since these
// tests also run before `npm publish`, where a timeout would stop a release.
vi.setConfig({ testTimeout: 30_000 });

interface Step {
    name?: string;
    run?: string;
    if?: string;
    env?: Record<string, string>;
    'continue-on-error'?: boolean;
    'timeout-minutes'?: number;
}

/** A number the script takes from the environment, as it defaults when the environment gives none. */
function scriptDefault(name: string): number {
    const m = new RegExp(`"\\$\\{${name}:-(\\d+)\\}"`).exec(
        readFileSync(join(ROOT, '_dev_/announce-release.sh'), 'utf8')
    );
    expect(m, `the script's default for ${name}`).not.toBeNull();
    return Number(m![1]);
}

function workflow(file: string) {
    return parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8'));
}

/** The step that runs the script, and its index; `{}` and -1 when there is none. */
function announceStep(steps: Step[]): [Step, number] {
    const index = steps.findIndex((s) => (s.run ?? '').includes('_dev_/announce-release.sh'));
    return [steps[index] ?? {}, index];
}

/**
 * A step's env as the runner gives it: `${{ secrets.X }}` is the secret's value here,
 * `${{ secrets.X != '' }}` is 'true' or 'false' as `present` says, and any other
 * expression is refused, so one holding the notes cannot slip in.
 */
function runnerEnv(env: Record<string, string>, present: SecretName[] = NAMES): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).map(([k, v]) => {
            const value = /^\$\{\{ secrets\.(\w+) \}\}$/.exec(v)?.[1] as SecretName | undefined;
            if (value && value in SECRETS) return [k, SECRETS[value]];
            const set = /^\$\{\{ secrets\.(\w+) != '' \}\}$/.exec(v)?.[1] as SecretName | undefined;
            if (set && set in SECRETS) return [k, String(present.includes(set))];
            if (v === '${{ github.token }}') return [k, 'github-token'];
            if (v === '${{ inputs.tag }}') return [k, ''];
            expect(v, `${k} takes no other expression`).not.toContain('${{');
            return [k, v];
        })
    );
}

interface Release {
    tag_name?: string;
    prerelease?: boolean;
    body?: string | null;
    html_url?: string;
}

function release(over: Release = {}): Release {
    return {
        tag_name: 'v0.7.1',
        prerelease: false,
        body: 'Notes',
        html_url: `https://github.com/${REPO}/releases/tag/v0.7.1`,
        ...over,
    };
}

let dir: string;
let bin: string;

const STANDINS: Record<string, string> = {
    // `npm view <package>@<version> version …`: the version when FAKE_NPM_LISTED names it,
    // E404 otherwise; with FAKE_NPM_HANG it never answers.
    npm: `#!/bin/sh
echo "$*" >> "$FAKE_DIR/npm.log"
[ "$1" = view ] || exit 2
[ -n "$FAKE_NPM_HANG" ] && exec sleep 60
version="\${2##*@}"
case " $FAKE_NPM_LISTED " in
    *" $version "*) echo "$version"; exit 0 ;;
esac
echo "npm error 404 No match found for version $version" >&2
exit 1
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
    // `gh api <path>`: FAKE_GH_RELEASE, or with FAKE_GH_MISSING, GitHub's 404 and a failure.
    gh: `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DIR/gh.log"
if [ -n "$FAKE_GH_MISSING" ]; then echo '{"message":"Not Found","status":"404"}'; exit 1; fi
printf '%s\\n' "$FAKE_GH_RELEASE"
`,
};

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-post-'));
    bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, text] of Object.entries(STANDINS)) {
        writeFileSync(join(bin, name), text, { mode: 0o755 });
    }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Run {
    status: number | null;
    stdout: string;
    stderr: string;
    ms: number;
}

/** Runs `command` under `bash -e` (a runner's default shell) from the repo root. */
function bash(command: string, env: Record<string, string | undefined>): Run {
    const base: Record<string, string> = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME ?? dir,
        FAKE_DIR: dir,
        FAKE_NPM_LISTED: '0.6.8 0.7.0 0.7.1 1.0.0-beta.1',
        FAKE_MM_BASE: SECRETS.MATTERMOST_BASE_URL,
        FAKE_MM_TOKEN: SECRETS.MATTERMOST_BOT_TOKEN,
        FAKE_MM_CHANNEL: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
    };
    for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete base[k];
        else base[k] = v;
    }
    const start = Date.now();
    const r = spawnSync('bash', ['-e', '-c', command], { cwd: ROOT, env: base, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - start };
}

/** Runs the script on a release event holding `rel` (or on `rel` itself, when it is text). */
function script(rel: Release | string, env: Record<string, string | undefined> = {}): Run {
    const event = join(dir, 'event.json');
    writeFileSync(event, typeof rel === 'string' ? rel : JSON.stringify({ action: 'published', release: rel }));
    return bash(`_dev_/announce-release.sh "${event}"`, env);
}

/** The payload a dry run prints last. */
function dryPayload(
    rel: Release,
    env: Record<string, string | undefined> = {}
): { channel_id: string; message: string } {
    const r = script(rel, { DRY_RUN: '1', ...env });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout.trimEnd().split('\n').pop()!);
}

/** The message a dry run builds. */
function message(rel: Release, env: Record<string, string | undefined> = {}): string {
    const payload = dryPayload(rel, env);
    expect(payload).toEqual({ channel_id: '<MATTERMOST_BOT_CHANNEL_ID>', message: expect.any(String) });
    return payload.message;
}

/** The notes as posted: everything after the blank line below the links. */
function notesOf(text: string): string {
    const blank = text.indexOf('\n\n');
    return blank < 0 ? '' : text.slice(blank + 2);
}

// Mattermost's two renderers: its fork of marked on the web and desktop apps (vendored byte-exact
// from mattermost/marked), and CommonMark in the mobile apps, read here with commonmark.js, which
// their fork (@mattermost/commonmark) builds on: the fork changes only where a table may start.
const MARKED_FORK = join(ROOT, 'src/test-helpers/mattermost-marked.cjs');
const renderMarked = createRequire(import.meta.url)(MARKED_FORK) as (markdown: string) => string;
const renderCommonMark = (markdown: string) => new HtmlRenderer().render(new Parser().parse(markdown));

/** Whether each of Mattermost's renderers shows both links of a message as links, not as code. */
function linksRender(text: string): { marked: boolean; commonmark: boolean } {
    const links = (html: string) =>
        /<a href="https:\/\/www\.npmjs\.com\/package\/[^"]*">npm<\/a> · <a href="https:\/\/github\.com\/[^"]*">Release notes<\/a>/.test(
            html
        );
    return { marked: links(renderMarked(text)), commonmark: links(renderCommonMark(text)) };
}

/** The message with its links moved below the notes. */
function linksBelow(text: string): string {
    const [title, links] = text.split('\n');
    return `${title}\n${notesOf(text)}\n\n${links}`;
}

/** The jq program the script builds the message with, as it stands in the script. */
const PROGRAM = /--arg repo "\$repo" '\n([\s\S]*?)\n' "\$event"/.exec(
    readFileSync(join(ROOT, '_dev_/announce-release.sh'), 'utf8')
)?.[1];

/** The messages the script's program builds for each body, in one jq run. */
function messages(bodies: string[]): string[] {
    expect(PROGRAM, 'the jq program, found in the script').toBeTruthy();
    const input = bodies.map((body) => JSON.stringify({ release: { tag_name: 'v0.7.1', body } })).join('\n');
    const r = spawnSync(
        'jq',
        ['-c', '--arg', 'package', PACKAGE, '--arg', 'version', '0.7.1', '--arg', 'repo', REPO, PROGRAM!],
        {
            input,
            encoding: 'utf8',
            maxBuffer: 1 << 26,
        }
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l) as string);
}

const posts = (): unknown[] =>
    existsSync(join(dir, 'posts.jsonl'))
        ? readFileSync(join(dir, 'posts.jsonl'), 'utf8')
              .trimEnd()
              .split('\n')
              .map((l) => JSON.parse(l))
        : [];
const curlCalled = () => existsSync(join(dir, 'curl.args'));

describe('the message', () => {
    it('names the package and version, then links npm and the release, then gives the notes', () => {
        expect(message(release())).toBe(
            `**${PACKAGE} 0.7.1** released\n` +
                `[npm](https://www.npmjs.com/package/${PACKAGE}/v/0.7.1) · ` +
                `[Release notes](https://github.com/${REPO}/releases/tag/v0.7.1)\n\nNotes`
        );
    });

    it('links the release by its repository and tag, on a runner and off one', () => {
        expect(message(release(), { GITHUB_REPOSITORY: 'other/repo' })).toContain(
            '[Release notes](https://github.com/other/repo/releases/tag/v0.7.1)'
        );
    });

    it('ends the post at the links when the notes are empty, missing or only whitespace', () => {
        for (const body of ['', null, ' \r\n\r\n\t\n']) {
            expect(message(release({ body }))).toBe(
                `**${PACKAGE} 0.7.1** released\n` +
                    `[npm](https://www.npmjs.com/package/${PACKAGE}/v/0.7.1) · ` +
                    `[Release notes](https://github.com/${REPO}/releases/tag/v0.7.1)`
            );
        }
    });

    it('drops carriage returns and trailing blank lines from the notes, before it measures them', () => {
        expect(notesOf(message(release({ body: 'one\r\ntwo\r\n\r\n  \r\n\n' })))).toBe('one\ntwo');
        expect(notesOf(message(release({ body: 'f'.repeat(2990) + '\r\n'.repeat(20) })))).toBe('f'.repeat(2990));
    });

    it('keeps notes of 3,000 code points whole and cuts longer ones at 3,000, never inside a character', () => {
        expect(notesOf(message(release({ body: 'é'.repeat(3000) })))).toBe('é'.repeat(3000));
        expect(notesOf(message(release({ body: '→'.repeat(3001) })))).toBe('→'.repeat(3000) + '…');
        // 😀 is two UTF-16 units and four bytes: the cut counts it once.
        expect(notesOf(message(release({ body: '😀'.repeat(3001) })))).toBe('😀'.repeat(3000) + '…');
    });

    it('carries quotes, backticks, $(…) and backslashes through intact, as JSON', () => {
        const body = 'He said "hi" `rm -rf /` $(touch pwned) \\n \\" \'single\' %s ${HOME}';
        expect(notesOf(message(release({ body })))).toBe(body);
        expect(existsSync(join(ROOT, 'pwned'))).toBe(false);
    });

    it('control: the same notes pasted into JSON by hand do not parse', () => {
        const body = 'He said "hi" `rm -rf /` $(touch pwned)';
        expect(() => JSON.parse(`{"message": "${body}"}`)).toThrow();
    });

    it('cuts with nothing after the ellipsis, leaving a code block or a list item open below the links', () => {
        const x = 'x'.repeat(4000);
        const bodies = [
            // Inside a fenced code block, inside one under a list item, inside one on a list item's marker
            // line, inside a list item's paragraph, and inside a ~~~~ block holding a ``` line.
            'intro\n```ts\n' + x,
            '1. Install:\n   ```bash\n   ' + x,
            '- ```bash\n  ' + x,
            '- an item whose paragraph runs on ' + x,
            '~~~~\n```\n' + x,
        ];
        for (const body of bodies) {
            const text = message(release({ body }));
            expect(notesOf(text), body.slice(0, 20)).toBe(body.slice(0, 3000) + '…');
            expect(linksRender(text), body.slice(0, 20)).toEqual({ marked: true, commonmark: true });
        }
        // Cut just after a closing fence at the margin: "```…" closes nothing.
        const afterFence = 'p'.repeat(2987) + '\n```\ncode\n```' + '\nmore ' + x;
        const fenced = message(release({ body: afterFence }));
        expect(notesOf(fenced).endsWith('\n```\ncode\n```…')).toBe(true);
        expect(linksRender(fenced)).toEqual({ marked: true, commonmark: true });
        // Control: below notes cut inside a code block at the margin, or just after its closing fence,
        // CommonMark renders the links as code.
        for (const body of [bodies[0], afterFence]) {
            expect(linksRender(linksBelow(message(release({ body })))).commonmark, body.slice(-20)).toBe(false);
        }
    });

    it("renders the links as links in both of Mattermost's renderers wherever the cut falls in an install section", () => {
        const section = [
            '## Install',
            '',
            '1. Add the package:',
            '',
            '   ```bash',
            '   npm install langsys-js-react',
            '   ```',
            '',
            '2. Wrap the app:',
            '   ~~~~tsx',
            '   <LangsysProvider seed={seed}>',
            '   ```',
            '     <App />',
            '   </LangsysProvider>',
            '   ~~~~',
            '- ```bash',
            '  npm run build',
            '  ```',
            '  - nested:',
            '    ```',
            '    deeper',
            '    ```',
            '',
            '```npm i x``` is inline code.',
            '',
            '  ```',
            '  last',
            '  ```',
            '',
            '```',
            'end',
            '```',
            'after',
        ].join('\n');
        // The cut falls at each position of the section in turn.
        const bodies = [...section].map((_, at) => 'p'.repeat(3000 - at) + section);
        const texts = messages(bodies);
        texts.forEach((text, at) => expect(notesOf(text), `cut at ${at}`).toBe(bodies[at].slice(0, 3000) + '…'));
        const broken = texts.flatMap((text, at) => {
            const r = linksRender(text);
            return r.marked && r.commonmark ? [] : [at];
        });
        expect(broken).toEqual([]);
        // Control: with the links below the notes, cuts inside a code block render them as code in CommonMark.
        expect(texts.filter((text) => !linksRender(linksBelow(text)).commonmark).length).toBeGreaterThan(0);
    });

    it('renders with the marked fork as vendored: mattermost/marked lib/marked.js at 467bc9e', () => {
        const bytes = readFileSync(MARKED_FORK);
        const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        expect(blob).toBe('7196cde07df80d247da6a8e1e162769854359cee');
    });

    it('quiets every @ before all, channel or here, in any case and whatever follows; other @ words stay', () => {
        const notes = notesOf(
            message(release({ body: '@channel, @Here and @ALL: x.@all _@here_ @allison me@here.com @babel/core' }))
        );
        expect(notes).toBe(
            `@${ZW}channel, @${ZW}Here and @${ZW}ALL: x.@${ZW}all _@${ZW}here_ @${ZW}allison me@${ZW}here.com @babel/core`
        );
    });

    it('leaves no live mention where the cut falls', () => {
        expect(notesOf(message(release({ body: 'x'.repeat(2995) + ' @allison' })))).toBe(
            'x'.repeat(2995) + ` @${ZW}all…`
        );
    });

    it('counts the 3,000 before the zero-width spaces it adds', () => {
        const body = '@all @here ' + 'x'.repeat(2988);
        expect(body).toHaveLength(2999);
        expect(notesOf(message(release({ body })))).toBe(`@${ZW}all @${ZW}here ` + 'x'.repeat(2988));
    });

    it('builds a payload from 125,000 characters of notes, over 128 KiB, in seconds', () => {
        const multibyte = '→é😀 "q" `b` $(x)\r\n'.repeat(7000);
        expect(Buffer.byteLength(multibyte)).toBeGreaterThan(128 * 1024);
        const r = script(release({ body: multibyte }), { DRY_RUN: '1' });
        expect(r.status, r.stderr).toBe(0);
        expect(r.ms).toBeLessThan(5000);
        const notes = notesOf(JSON.parse(r.stdout.trimEnd().split('\n').pop()!).message);
        expect([...notes]).toHaveLength(3001);
        expect(notes).toBe([...multibyte.replaceAll('\r', '')].slice(0, 3000).join('') + '…');
        // jq's gsub/sub slow sharply as their matches grow: 31,250 carriage returns take it ~18 s.
        const returns = script(release({ body: 'ab\r\n'.repeat(31_250) }), { DRY_RUN: '1' });
        expect(returns.status, returns.stderr).toBe(0);
        expect(returns.ms).toBeLessThan(5000);
        const spaces = script(release({ body: 'x' + ' '.repeat(60_000) + 'y' + '\n'.repeat(60_000) }), {
            DRY_RUN: '1',
        });
        expect(spaces.status, spaces.stderr).toBe(0);
        expect(spaces.ms).toBeLessThan(5000);
    });
});

describe("a pre-release is marked by the version's own number", () => {
    const marked = (text: string) => text.includes('** (pre-release) released');

    it('marks a version with a semver pre-release part', () => {
        expect(marked(message(release({ tag_name: 'v1.0.0-beta.1' })))).toBe(true);
    });

    it('does not mark a maintenance release on an older line, whatever dist-tag it goes out under', () => {
        expect(marked(message(release({ tag_name: 'v0.6.8' })))).toBe(false);
    });

    it('does not mark a plain version GitHub flags as a pre-release', () => {
        expect(marked(message(release({ prerelease: true })))).toBe(false);
    });

    it('does not take a build part for a pre-release', () => {
        for (const tag_name of ['v0.7.1+build.5', 'v0.7.1+build-5']) {
            expect(marked(message(release({ tag_name }), { FAKE_NPM_LISTED: '' })), tag_name).toBe(false);
        }
    });
});

describe('a real run', () => {
    const args = () => readFileSync(join(dir, 'curl.args'), 'utf8');

    it('posts the message once to the stand-in Mattermost, as the bot, with no warning', () => {
        const r = script(release(), SECRETS);
        expect(r.status).toBe(0);
        expect(r.stdout).not.toContain('::warning::');
        expect(r.stdout).toContain(`Announced ${PACKAGE} 0.7.1 in Langsys Logs.`);
        expect(r.stdout + r.stderr).not.toMatch(NOT_TO_PRINT);
        expect(posts()).toEqual([{ channel_id: SECRETS.MATTERMOST_BOT_CHANNEL_ID, message: message(release()) }]);
    });

    it('gives curl the token in a header file, never as an argument', () => {
        script(release(), SECRETS);
        expect(posts()).toHaveLength(1);
        expect(args()).not.toContain(SECRETS.MATTERMOST_BOT_TOKEN);
    });

    it('bounds the post, so a Mattermost that never answers cannot hold the step to its limit', () => {
        script(release(), SECRETS);
        const list = args().split('\n');
        const at = list.indexOf('--max-time');
        expect(at, 'curl --max-time').toBeGreaterThanOrEqual(0);
        expect(Number(list[at + 1])).toBeGreaterThan(0);
        expect(Number(list[at + 1])).toBeLessThanOrEqual(POST_LIMIT);
    });

    it('takes a base URL with a trailing slash', () => {
        script(release(), { ...SECRETS, MATTERMOST_BASE_URL: `${SECRETS.MATTERMOST_BASE_URL}/` });
        expect(posts()).toHaveLength(1);
    });

    it('never fails, never prints a host or a secret, and says why nothing was announced', () => {
        const cases: [string, Release | string, Record<string, string | undefined>][] = [
            ['Mattermost could not be reached', release(), { ...SECRETS, FAKE_CURL_EXIT: '7' }],
            ['Mattermost answered HTTP 500', release(), { ...SECRETS, FAKE_MM_STATUS: '500' }],
            [
                'Mattermost answered HTTP 401',
                release(),
                { ...SECRETS, MATTERMOST_BOT_TOKEN: 'another-token-not-to-print' },
            ],
            [
                'not available to this repository: MATTERMOST_BOT_TOKEN$',
                release(),
                { ...SECRETS, MATTERMOST_BOT_TOKEN: '' },
            ],
            [
                'not available to this repository: MATTERMOST_BASE_URL, MATTERMOST_BOT_TOKEN, MATTERMOST_BOT_CHANNEL_ID$',
                release(),
                {},
            ],
            ['the event file is not JSON', 'not json', SECRETS],
            ['the event holds no release.tag_name', '{"release":{"message":"Not Found"}}', SECRETS],
            ['the event holds no release.tag_name', JSON.stringify(release()), SECRETS],
        ];
        for (const [why, rel, env] of cases) {
            rmSync(join(dir, 'posts.jsonl'), { force: true });
            const r = script(rel, env);
            expect(r.status, why).toBe(0);
            expect(r.stdout, why).toMatch(
                new RegExp(`^::warning::The release was not announced in Langsys Logs: .*${why}`, 'm')
            );
            expect(r.stdout + r.stderr, why).not.toMatch(NOT_TO_PRINT);
            expect(posts(), why).toEqual([]);
        }
    });

    it('with no event file to read, warns and posts nothing', () => {
        const r = bash('_dev_/announce-release.sh', { ...SECRETS, GITHUB_EVENT_PATH: undefined });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/^::warning::.*no event file/m);
        expect(curlCalled()).toBe(false);
    });

    it('announces with a warning when npm never lists the version within the window', () => {
        const r = script(release(), { ...SECRETS, FAKE_NPM_LISTED: '', RELEASE_POST_WINDOW: '2' });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/^::warning::npm did not list .*0\.7\.1 within 2 seconds; announcing anyway$/m);
        expect(posts()).toHaveLength(1);
        expect(r.ms).toBeLessThan(8000);
        // It pauses between reads: one now, one when the window ends.
        expect(readFileSync(join(dir, 'npm.log'), 'utf8').trimEnd().split('\n')).toHaveLength(2);
    });

    it('ends each read at its own limit when the registry never answers, and the wait at its window', () => {
        const r = script(release(), {
            ...SECRETS,
            FAKE_NPM_HANG: '1',
            RELEASE_POST_WINDOW: '3',
            RELEASE_POST_READ_LIMIT: '1',
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/^::warning::npm did not list/m);
        expect(posts()).toHaveLength(1);
        expect(r.ms).toBeLessThan(10_000);
        const reads = readFileSync(join(dir, 'npm.log'), 'utf8').trimEnd().split('\n');
        expect(reads.length).toBeGreaterThanOrEqual(2);
        expect(reads[0]).toBe(`view ${PACKAGE}@0.7.1 version --prefer-online --fetch-retries=0 --fetch-timeout=20000`);
    });
});

describe('a dry run', () => {
    it('fails on an event it cannot build a payload from', () => {
        expect(script('not json', { DRY_RUN: '1' }).status).toBe(1);
        expect(script('{"release":{}}', { DRY_RUN: '1' }).status).toBe(1);
    });

    it('says which secrets are missing from the booleans it is handed, and posts nothing', () => {
        const all = script(release(), { DRY_RUN: '1', ...Object.fromEntries(NAMES.map((n) => [n, 'true'])) });
        expect(all.stdout).toContain(
            'MATTERMOST_BASE_URL, MATTERMOST_BOT_TOKEN and MATTERMOST_BOT_CHANNEL_ID are set for this run.'
        );
        const some = script(release(), {
            DRY_RUN: '1',
            GITHUB_ACTIONS: 'true',
            MATTERMOST_BASE_URL: 'false',
            MATTERMOST_BOT_TOKEN: 'true',
            MATTERMOST_BOT_CHANNEL_ID: 'false',
        });
        expect(some.stdout).toMatch(
            /^::warning::Not available to this run: MATTERMOST_BASE_URL, MATTERMOST_BOT_CHANNEL_ID\. A release run without all three announces nothing; a pull request from a fork never gets them\.$/m
        );
        expect(curlCalled()).toBe(false);
    });

    it('shows the channel by its secret name and prints no secret it is handed', () => {
        const r = script(release(), { DRY_RUN: '1', ...SECRETS });
        expect(JSON.parse(r.stdout.trimEnd().split('\n').pop()!).channel_id).toBe('<MATTERMOST_BOT_CHANNEL_ID>');
        expect(r.stdout + r.stderr).not.toMatch(NOT_TO_PRINT);
        expect(curlCalled()).toBe(false);
    });

    it('prints notes holding a workflow command between ::stop-commands:: and its end token', () => {
        const r = script(release({ body: '::error::x' }), { DRY_RUN: '1', GITHUB_ACTIONS: 'true' });
        const lines = r.stdout.split('\n');
        const stop = lines.findIndex((l) => l.startsWith('::stop-commands::'));
        const token = lines[stop]?.slice('::stop-commands::'.length);
        expect(stop).toBeGreaterThanOrEqual(0);
        expect(token).toMatch(/\S{8,}/);
        expect(lines.indexOf('::error::x')).toBeGreaterThan(stop);
        expect(lines.indexOf(`::${token}::`)).toBeGreaterThan(lines.lastIndexOf('::error::x'));
        // The token is new each run, so notes cannot hold it.
        const again = script(release({ body: '::error::x' }), { DRY_RUN: '1', GITHUB_ACTIONS: 'true' });
        expect(again.stdout).toMatch(/^::stop-commands::\S+$/m);
        expect(again.stdout).not.toContain(`::stop-commands::${token}\n`);
    });

    it('reads npm once and does not wait', () => {
        const r = script(release(), { DRY_RUN: '1', FAKE_NPM_LISTED: '' });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain(`npm does not list ${PACKAGE}@0.7.1`);
        expect(r.ms).toBeLessThan(5000);
    });
});

describe('publish.yml', () => {
    const wf = workflow('publish.yml');
    const job = wf.jobs.publish;
    const steps: Step[] = job.steps;
    const [step, index] = announceStep(steps);

    it('runs only for a published release, publishing through the npm-publish environment', () => {
        expect(wf.on).toEqual({ release: { types: ['published'] } });
        expect(job.environment).toBe('npm-publish');
        expect(job.permissions['id-token']).toBe('write');
        expect(job['timeout-minutes']).toBeUndefined();
    });

    it('announces after npm publish succeeded, and an announcement that fails or hangs never fails the release', () => {
        const publish = steps.findIndex((s) => /^npm publish\b/.test(s.run ?? ''));
        expect(publish).toBeGreaterThanOrEqual(0);
        expect(index, 'a step runs _dev_/announce-release.sh').toBeGreaterThan(publish);
        expect(step.if === undefined || /^\s*(\$\{\{\s*)?success\(\)(\s*\}\})?\s*$/.test(step.if)).toBe(true);
        expect(step['continue-on-error']).toBe(true);
        // npm is polled for five minutes, each read bounded; the step's limit is a few minutes past the window,
        // the last read and the post, so the window ends the polling and the limit ends only a hang.
        const window = scriptDefault('RELEASE_POST_WINDOW');
        const readLimit = scriptDefault('RELEASE_POST_READ_LIMIT');
        expect(window).toBe(300);
        expect(readLimit).toBeGreaterThan(0);
        expect(readLimit).toBeLessThanOrEqual(30);
        expect(step['timeout-minutes']! * 60).toBeGreaterThanOrEqual(window + readLimit + POST_LIMIT + 120);
        expect(step['timeout-minutes']).toBeLessThanOrEqual(15);
    });

    it('hands each secret to the script under the name it reads, and the notes through neither env nor run', () => {
        expect(step.env).toEqual(Object.fromEntries(NAMES.map((n) => [n, `\${{ secrets.${n} }}`])));
        expect(JSON.stringify(step)).not.toContain('github.event.release');
        expect(step.run).not.toContain('${{');
    });

    it('announces the release in the event file', () => {
        const event = join(dir, 'event.json');
        writeFileSync(event, JSON.stringify({ action: 'published', release: release({ body: 'From the event' }) }));
        const r = bash(step.run!, { ...runnerEnv(step.env ?? {}), GITHUB_EVENT_PATH: event, GITHUB_ACTIONS: 'true' });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).not.toContain('::warning::');
        expect(r.stdout + r.stderr).not.toMatch(NOT_TO_PRINT);
        expect(posts()).toHaveLength(1);
        expect((posts()[0] as { message: string }).message).toMatch(/\n\nFrom the event$/);
    });
});

describe('release-post-dry-run.yml', () => {
    const wf = workflow('release-post-dry-run.yml');
    const job = wf.jobs['dry-run'];
    const steps: Step[] = job.steps;
    const [step, index] = announceStep(steps);

    it('runs on every push and pull request, and by hand for a tag', () => {
        expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);
        expect(wf.on.push).toBeNull();
        expect(wf.on.workflow_dispatch.inputs.tag.required).toBe(true);
        expect(job.permissions).toEqual({ contents: 'read' });
    });

    it('is handed only whether each secret is set, never a value, and fails CI when it cannot build a payload', () => {
        expect(index, 'a step runs _dev_/announce-release.sh').toBeGreaterThanOrEqual(0);
        expect(step.env).toEqual({
            GH_TOKEN: '${{ github.token }}',
            TAG: '${{ inputs.tag }}',
            DRY_RUN: '1',
            ...Object.fromEntries(NAMES.map((n) => [n, `\${{ secrets.${n} != '' }}`])),
        });
        expect(step['continue-on-error']).toBeUndefined();
        expect(step.if).toBeUndefined();
        expect(step.run).not.toContain('${{');
    });

    const env = () => ({
        ...runnerEnv(step.env ?? {}, ['MATTERMOST_BOT_TOKEN']),
        GITHUB_REPOSITORY: REPO,
        RUNNER_TEMP: dir,
    });

    it("prints the latest release's payload, as a release run reads it, and posts nothing", () => {
        const r = bash(step.run!, { ...env(), FAKE_GH_RELEASE: JSON.stringify(release()) });
        expect(r.status, r.stderr).toBe(0);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(`api repos/${REPO}/releases/latest\n`);
        expect(JSON.parse(r.stdout.trimEnd().split('\n').pop()!)).toEqual({
            channel_id: '<MATTERMOST_BOT_CHANNEL_ID>',
            message: message(release()),
        });
        expect(r.stdout).toContain('Not available to this run: MATTERMOST_BASE_URL, MATTERMOST_BOT_CHANNEL_ID.');
        expect(curlCalled()).toBe(false);
        expect(bash(step.run!, { ...env(), FAKE_GH_MISSING: '1' }).status).not.toBe(0);
    });

    it('prints the payload for the tag a manual run names, reading a tag with no release as empty notes', () => {
        const tagged = bash(step.run!, {
            ...env(),
            TAG: 'v0.6.8',
            FAKE_GH_RELEASE: JSON.stringify(release({ tag_name: 'v0.6.8' })),
        });
        expect(tagged.status, tagged.stderr).toBe(0);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(`api repos/${REPO}/releases/tags/v0.6.8\n`);
        expect(tagged.stdout).toContain(`**${PACKAGE} 0.6.8** released\n[npm]`);
        expect(tagged.stdout).toContain('/releases/tag/v0.6.8)\n\nNotes\n');
        const bare = bash(step.run!, { ...env(), TAG: 'v0.6.9', FAKE_GH_MISSING: '1', FAKE_NPM_LISTED: '' });
        expect(bare.status, bare.stderr).toBe(0);
        expect(bare.stdout).toContain(`**${PACKAGE} 0.6.9** released\n[npm]`);
    });
});
