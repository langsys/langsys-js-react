// The Langsys Logs announcement (SDK spec REL-1): `_dev_/announce-release.sh`, and how
// `.github/workflows/publish.yml` and `release-post-dry-run.yml` run it. The script runs
// with `npm`, `curl` and `gh` replaced by stand-ins on PATH (test-helpers/release-standins.ts),
// so nothing here reaches the registry, Mattermost or GitHub; the curl stand-in is a stand-in
// Mattermost, answering 201 only to the request REL-1 describes. The workflow steps run as the
// runner runs them: their own `run` text, under `bash -e`, with the env the workflow gives
// them. The release run as a whole, and the notice of a failed one, are in release.test.ts.
import { HtmlRenderer, Parser } from 'commonmark';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    NAMES,
    NOT_TO_PRINT,
    PACKAGE,
    REPO,
    ROOT,
    SECRETS,
    announcement,
    failureNotice,
    posts as postsIn,
    runnerEnv,
    standins,
    workflow,
    type Step,
} from './test-helpers/release-standins';

const ZW = '​';
// The longest the post itself may take, in seconds.
const POST_LIMIT = 30;

// Each case runs the script, some through a wait for npm: room for a slow runner.
vi.setConfig({ testTimeout: 30_000 });

/** A number the script takes from the environment, as it defaults when the environment gives none. */
function scriptDefault(name: string): number {
    const m = new RegExp(`"\\$\\{${name}:-(\\d+)\\}"`).exec(
        readFileSync(join(ROOT, '_dev_/announce-release.sh'), 'utf8')
    );
    expect(m, `the script's default for ${name}`).not.toBeNull();
    return Number(m![1]);
}

/** The step that runs the script with `args`, and its index; `{}` and -1 when there is none. */
function announceStep(steps: Step[], args: string): [Step, number] {
    const index = steps.findIndex((s) => s.run === `_dev_/announce-release.sh ${args}`);
    return [steps[index] ?? {}, index];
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

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-post-'));
    bin = standins(dir);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const posts = () => postsIn(dir);

interface Run {
    status: number | null;
    stdout: string;
    stderr: string;
    ms: number;
}

/** Runs `command` under `bash -e` (a runner's default shell), from the repo root unless `cwd` says. */
function bash(command: string, env: Record<string, string | undefined>, cwd = ROOT): Run {
    const base: Record<string, string> = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME ?? dir,
        FAKE_DIR: dir,
        FAKE_NPM_LISTED: '0.6.8 0.7.0 0.7.1 1.0.0-beta.1',
        FAKE_MM_BASE: SECRETS.MATTERMOST_BASE_URL,
        FAKE_MM_TOKEN: SECRETS.MATTERMOST_BOT_TOKEN,
        FAKE_MM_CHANNEL: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
        GH_TOKEN: 'github-token',
    };
    for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete base[k];
        else base[k] = v;
    }
    const start = Date.now();
    const r = spawnSync('bash', ['-e', '-c', command], { cwd, env: base, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - start };
}

/**
 * Runs the script for the tag v0.7.1, with GitHub answering `rel` for its release (or `rel`
 * itself, when it is text).
 */
function script(rel: Release | string, env: Record<string, string | undefined> = {}): Run {
    const file = join(dir, 'release.json');
    writeFileSync(file, typeof rel === 'string' ? rel : JSON.stringify(rel));
    return bash('_dev_/announce-release.sh v0.7.1', { FAKE_GH_RELEASE_FILE: file, ...env });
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

const CHANGES = '\n\n**Changes:**\n';

/** The notes as posted: everything below the **Changes:** line under the facts. */
function notesOf(text: string): string {
    const at = text.indexOf(CHANGES);
    return at < 0 ? '' : text.slice(at + CHANGES.length);
}

// Mattermost's two renderers: its fork of marked on the web and desktop apps (vendored byte-exact
// from mattermost/marked), and CommonMark in the mobile apps, read here with commonmark.js, which
// their fork (@mattermost/commonmark) builds on: the fork changes only where a table may start.
const MARKED_FORK = join(ROOT, 'src/test-helpers/mattermost-marked.cjs');
const renderMarked = createRequire(import.meta.url)(MARKED_FORK) as (markdown: string) => string;
const renderCommonMark = (markdown: string) => new HtmlRenderer().render(new Parser().parse(markdown));

/**
 * The channel-wide mentions Mattermost's server finds in a post: it parses the post as CommonMark,
 * which decodes character references, joins adjacent text nodes, and looks for mentions in the
 * text (server/channels/app/notification.go).
 */
function mentionsIn(markdown: string): string[] {
    const found: string[] = [];
    let text = '';
    const flush = () => {
        found.push(...(text.match(/@(?:all|channel|here)/gi) ?? []));
        text = '';
    };
    const walker = new Parser().parse(markdown).walker();
    for (let event = walker.next(); event; event = walker.next()) {
        if (event.node.type === 'text') text += event.node.literal ?? '';
        else flush();
    }
    flush();
    return found;
}

/** Whether each of Mattermost's renderers shows both links of a message as links, not as code. */
function linksRender(text: string): { marked: boolean; commonmark: boolean } {
    const links = (html: string) =>
        /<code>Registry<\/code> <a href="https:\/\/www\.npmjs\.com\/package\/[^"]*">npm<\/a>/.test(html) &&
        /<code>Release notes<\/code> <a href="https:\/\/github\.com\/[^"]*">GitHub<\/a>/.test(html);
    return { marked: links(renderMarked(text)), commonmark: links(renderCommonMark(text)) };
}

/** The message with its facts, the links among them, moved below the notes. */
function linksBelow(text: string): string {
    const [heading, ...rest] = text.slice(0, text.indexOf(CHANGES)).split('\n');
    return `${heading}${CHANGES}${notesOf(text)}\n\n${rest.join('\n')}`;
}

/** The jq program the script builds the message with, as it stands in the script. */
const PROGRAM = /--arg duration "\$\(duration\)" '\n([^']*)\n' "\$release"/.exec(
    readFileSync(join(ROOT, '_dev_/announce-release.sh'), 'utf8')
)?.[1];

/** The messages the script's program builds for each body, in one jq run. */
function messages(bodies: string[]): string[] {
    expect(PROGRAM, 'the jq program, found in the script').toBeTruthy();
    const input = bodies.map((body) => JSON.stringify({ release: { tag_name: 'v0.7.1', body } })).join('\n');
    const r = spawnSync(
        'jq',
        [
            '-c',
            ...['--arg', 'package', PACKAGE, '--arg', 'version', '0.7.1', '--arg', 'repo', REPO],
            ...['--arg', 'duration', '', PROGRAM!],
        ],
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

const curlCalled = () => existsSync(join(dir, 'curl.args'));

describe('the message', () => {
    it("is laid out as the API's deploy notice: the heading, the facts, then the notes under Changes", () => {
        expect(message(release())).toBe(
            `##### ${PACKAGE} - :rocket: Release v0.7.1 successful\n` +
                '`Version` 0.7.1\n' +
                `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/0.7.1)\n` +
                `\`Release notes\` [GitHub](https://github.com/${REPO}/releases/tag/v0.7.1)\n` +
                '\n**Changes:**\nNotes'
        );
        expect(message(release())).toBe(announcement('0.7.1', 'Notes'));
    });

    it('titles every version alike, with no mark for a pre-release part or for GitHub calling it one', () => {
        const title = (rel: Release) => message(rel).split('\n')[0];
        expect(title(release({ prerelease: true }))).toBe(`##### ${PACKAGE} - :rocket: Release v0.7.1 successful`);
        expect(
            title(
                release({
                    tag_name: 'v1.0.0-beta.1',
                    prerelease: true,
                    html_url: `https://github.com/${REPO}/releases/tag/v1.0.0-beta.1`,
                })
            )
        ).toBe(`##### ${PACKAGE} - :rocket: Release v1.0.0-beta.1 successful`);
    });

    it('links the release by its repository and tag, on a runner and off one', () => {
        expect(message(release(), { GITHUB_REPOSITORY: 'other/repo' })).toContain(
            '`Release notes` [GitHub](https://github.com/other/repo/releases/tag/v0.7.1)'
        );
    });

    it('ends the post at its Release notes line, with no blank line or Changes line, when the notes are empty, missing or only whitespace', () => {
        for (const body of ['', null, ' \r\n\r\n\t\n']) {
            expect(message(release({ body }))).toBe(
                `##### ${PACKAGE} - :rocket: Release v0.7.1 successful\n` +
                    '`Version` 0.7.1\n' +
                    `\`Registry\` [npm](https://www.npmjs.com/package/${PACKAGE}/v/0.7.1)\n` +
                    `\`Release notes\` [GitHub](https://github.com/${REPO}/releases/tag/v0.7.1)`
            );
        }
        const started = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, 'Z');
        const text = message(release({ body: '' }), { GITHUB_RUN_ID: '77', FAKE_GH_RUN_STARTED: started });
        expect(text).toMatch(/\n`Version` 0\.7\.1\n`Duration` \d+s\n`Registry` [^\n]+\n`Release notes` \[GitHub\]\([^)]*\)$/);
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

    it('quiets a mention whose @ or letters are character references, which Mattermost decodes before it looks', () => {
        // A reference without its `;` is plain text to Mattermost (`&#64channel`), and is left as written.
        const body =
            '&#64;channel, &#x040;here, &commat;all and @&#99;hannel; &#X40;HERE, &#0064;&#x41;Ll; &#64;babel/core &#64channel';
        // Control: as written, Mattermost's server reads six channel-wide mentions in it.
        expect(mentionsIn(body)).toHaveLength(6);
        const notes = notesOf(message(release({ body })));
        expect(notes).toBe(
            `&#64;${ZW}channel, &#x040;${ZW}here, &commat;${ZW}all and @${ZW}&#99;hannel; &#X40;${ZW}HERE, &#0064;${ZW}&#x41;Ll; &#64;babel/core &#64channel`
        );
        expect(mentionsIn(notes)).toEqual([]);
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
        const spaces = script(release({ body: 'x' + ' '.repeat(120_000) + 'y' + '\n'.repeat(60_000) }), {
            DRY_RUN: '1',
        });
        expect(spaces.status, spaces.stderr).toBe(0);
        expect(spaces.ms).toBeLessThan(5000);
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
            ["GitHub's answer is not a release", 'not json', SECRETS],
            ['the release holds no tag_name', '{"message":"Not Found"}', SECRETS],
            ['the release could not be read from GitHub', release(), { ...SECRETS, FAKE_GH_MISSING: '1' }],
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

    it('with no tag to announce, warns and posts nothing', () => {
        const r = bash('_dev_/announce-release.sh', SECRETS);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(
            /^::warning::The release was not announced in Langsys Logs: no release tag to announce$/m
        );
        expect(curlCalled()).toBe(false);
    });

    it('reads the release named by its tag from GitHub', () => {
        script(release(), SECRETS);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(`api repos/${REPO}/releases/tags/v0.7.1\n`);
    });

    it("gives the whole seconds since the run's start as its Duration, from GitHub's record of the run", () => {
        const started = new Date(Date.now() - 42_000).toISOString().replace(/\.\d+Z$/, 'Z');
        const r = script(release(), { ...SECRETS, GITHUB_RUN_ID: '77', FAKE_GH_RUN_STARTED: started });
        expect(r.status).toBe(0);
        expect(r.stdout).not.toContain('::warning::');
        const posted = posts()[0].message;
        const m =
            /\n`Version` 0\.7\.1\n`Duration` (\d+)s\n`Registry` [^\n]+\n`Release notes` \[GitHub\]\([^)]*\)\n\n\*\*Changes:\*\*\nNotes$/.exec(
                posted
            );
        expect(m, posted).not.toBeNull();
        expect(Number(m![1])).toBeGreaterThanOrEqual(42);
        expect(Number(m![1])).toBeLessThan(42 + POST_LIMIT);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toContain(`api repos/${REPO}/actions/runs/77\n`);
        // A failed run's notice gives it too.
        const failed = bash('_dev_/announce-release.sh --failed', {
            ...SECRETS,
            GITHUB_RUN_ID: '77',
            FAKE_GH_RUN_STARTED: started,
            FAILED_JOB: 'Release',
            RELEASE_VERSION: '0.7.1',
        });
        expect(failed.status, failed.stderr).toBe(0);
        const notice = posts()[1].message;
        expect(notice.startsWith(`${failureNotice('0.7.1', 'Release', '77')}\n\`Duration\` `), notice).toBe(true);
        expect(notice).toMatch(/\n`Duration` \d+s$/);
    });

    it("leaves the Duration line out, and posts as ever, when the run's start cannot be read", () => {
        const file = (name: string, text: string) => {
            writeFileSync(join(dir, name), text);
            return join(dir, name);
        };
        const future = new Date(Date.now() + 600_000).toISOString().replace(/\.\d+Z$/, 'Z');
        const cases: [string, Record<string, string | undefined>][] = [
            ['no run', { GITHUB_RUN_ID: undefined, FAKE_GH_RUN_STARTED: '2026-01-01T00:00:00Z' }],
            ['GitHub has no such run', { GITHUB_RUN_ID: '77' }],
            ['an answer that is not JSON', { GITHUB_RUN_ID: '77', FAKE_GH_RUN_FILE: file('a', 'not json') }],
            ['a run with no start', { GITHUB_RUN_ID: '77', FAKE_GH_RUN_FILE: file('b', '{"id":77}') }],
            ['a start that is no time', { GITHUB_RUN_ID: '77', FAKE_GH_RUN_STARTED: 'yesterday' }],
            ['a start in the future', { GITHUB_RUN_ID: '77', FAKE_GH_RUN_STARTED: future }],
        ];
        for (const [why, env] of cases) {
            rmSync(join(dir, 'posts.jsonl'), { force: true });
            const r = script(release(), { ...SECRETS, ...env });
            expect(r.status, why).toBe(0);
            expect(r.stdout, why).not.toContain('::warning::');
            expect(
                posts().map((p) => p.message),
                why
            ).toEqual([announcement('0.7.1', 'Notes')]);
        }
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
            // A window several read limits long, so the first read, ended at its limit, leaves
            // room for another before the window ends.
            RELEASE_POST_WINDOW: '6',
            RELEASE_POST_READ_LIMIT: '1',
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/^::warning::npm did not list/m);
        expect(posts()).toHaveLength(1);
        expect(r.ms).toBeLessThan(15_000);
        const reads = readFileSync(join(dir, 'npm.log'), 'utf8').trimEnd().split('\n');
        expect(reads.length).toBeGreaterThanOrEqual(2);
        expect(reads[0]).toBe(`view ${PACKAGE}@0.7.1 version --prefer-online --fetch-retries=0 --fetch-timeout=20000`);
    });
});

describe('a dry run', () => {
    it('fails on a release it cannot build a payload from', () => {
        expect(script('not json', { DRY_RUN: '1' }).status).toBe(1);
        expect(script('{}', { DRY_RUN: '1' }).status).toBe(1);
        expect(script('[]', { DRY_RUN: '1' }).status).toBe(1);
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

describe("publish.yml's release job", () => {
    const job = workflow('publish.yml').jobs.release;
    const steps: Step[] = job.steps;
    const [step, index] = announceStep(steps, '"$RELEASE_TAG"');

    it('announces after the publish, the tag and the release succeeded, and an announcement that fails or hangs never fails the release', () => {
        const publish = steps.findIndex((s) => s.run === '_dev_/release-publish.sh');
        expect(publish).toBeGreaterThanOrEqual(0);
        expect(index, 'a step runs _dev_/announce-release.sh').toBeGreaterThan(publish);
        expect(step.if).toMatch(/^success\(\) && /);
        expect(step.if).not.toMatch(/always\(\)/);
        expect(step['continue-on-error']).toBe(true);
        expect(job['timeout-minutes']).toBeUndefined();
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
        expect(step.env).toEqual({
            RELEASE_TAG: '${{ steps.plan.outputs.tag }}',
            GH_TOKEN: '${{ github.token }}',
            ...Object.fromEntries(NAMES.map((n) => [n, `\${{ secrets.${n} }}`])),
        });
        expect(step.run).not.toContain('${{');
    });

    it('announces the release the run made, read back from GitHub by its tag', () => {
        const file = join(dir, 'release.json');
        writeFileSync(file, JSON.stringify(release({ body: 'Read back' })));
        const env = runnerEnv(step.env ?? {}, { 'steps.plan.outputs.tag': 'v0.7.1', 'github.token': 'github-token' });
        const r = bash(step.run!, {
            ...env,
            GITHUB_REPOSITORY: REPO,
            GITHUB_ACTIONS: 'true',
            FAKE_GH_RELEASE_FILE: file,
        });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).not.toContain('::warning::');
        expect(r.stdout + r.stderr).not.toMatch(NOT_TO_PRINT);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(`api repos/${REPO}/releases/tags/v0.7.1\n`);
        expect(posts()).toHaveLength(1);
        expect(posts()[0].message).toBe(announcement('0.7.1', 'Read back'));
    });
});

describe('release-post-dry-run.yml', () => {
    const wf = workflow('release-post-dry-run.yml');
    const job = wf.jobs['dry-run'];
    const steps: Step[] = job.steps;
    const [step, index] = announceStep(steps, '"$TAG"');
    const [failure, failureIndex] = announceStep(steps, '--failed');

    it('runs on every push and pull request, and by hand for a tag', () => {
        expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);
        expect(wf.on.push).toBeNull();
        expect(wf.on.workflow_dispatch.inputs.tag.required).toBe(true);
        // actions: read for its own run's start, pull-requests: read for the failure notice's HEAD.
        expect(job.permissions).toEqual({ contents: 'read', 'pull-requests': 'read', actions: 'read' });
    });

    it('is handed only whether each secret is set, never a value, and fails CI when it cannot build a payload', () => {
        expect(index, 'a step runs _dev_/announce-release.sh "$TAG"').toBeGreaterThanOrEqual(0);
        expect(failureIndex, 'a step runs _dev_/announce-release.sh --failed').toBeGreaterThanOrEqual(0);
        const booleans = Object.fromEntries(NAMES.map((n) => [n, `\${{ secrets.${n} != '' }}`]));
        expect(step.env).toEqual({
            GH_TOKEN: '${{ github.token }}',
            TAG: '${{ inputs.tag }}',
            DRY_RUN: '1',
            ...booleans,
        });
        expect(failure.env).toEqual({
            DRY_RUN: '1',
            GH_TOKEN: '${{ github.token }}',
            FAILED_JOB: 'Release',
            RELEASE_VERSION: '0.0.0',
            ...booleans,
        });
        for (const s of [step, failure]) {
            expect(s['continue-on-error']).toBeUndefined();
            expect(s.if).toBeUndefined();
        }
    });

    const env = (s: Step, tag = '') => ({
        ...runnerEnv(s.env ?? {}, { 'github.token': 'github-token', 'inputs.tag': tag }, ['MATTERMOST_BOT_TOKEN']),
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: '77',
        RUNNER_TEMP: dir,
    });

    it("prints the latest release's payload, as a release run reads it, and posts nothing", () => {
        const file = join(dir, 'release.json');
        writeFileSync(file, JSON.stringify(release()));
        const r = bash(step.run!, { ...env(step), FAKE_GH_RELEASE_FILE: file });
        expect(r.status, r.stderr).toBe(0);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(
            `api repos/${REPO}/releases/latest\napi repos/${REPO}/actions/runs/77\n`
        );
        expect(JSON.parse(r.stdout.trimEnd().split('\n').pop()!)).toEqual({
            channel_id: '<MATTERMOST_BOT_CHANNEL_ID>',
            message: message(release()),
        });
        expect(r.stdout).toContain('Not available to this run: MATTERMOST_BASE_URL, MATTERMOST_BOT_CHANNEL_ID.');
        expect(curlCalled()).toBe(false);
        expect(bash(step.run!, { ...env(step), FAKE_GH_MISSING: '1' }).status).not.toBe(0);
    });

    it('prints the payload for the tag a manual run names, reading a tag with no release as empty notes', () => {
        const file = join(dir, 'release.json');
        writeFileSync(file, JSON.stringify(release({ tag_name: 'v0.6.8' })));
        const tagged = bash(step.run!, { ...env(step, 'v0.6.8'), FAKE_GH_RELEASE_FILE: file });
        expect(tagged.status, tagged.stderr).toBe(0);
        expect(readFileSync(join(dir, 'gh.log'), 'utf8')).toBe(
            `api repos/${REPO}/releases/tags/v0.6.8\napi repos/${REPO}/actions/runs/77\n`
        );
        expect(tagged.stdout).toContain(`##### ${PACKAGE} - :rocket: Release v0.6.8 successful\n\`Version\``);
        expect(tagged.stdout).toContain('/releases/tag/v0.6.8)\n\n**Changes:**\nNotes\n');
        const bare = bash(step.run!, { ...env(step, 'v0.6.9'), FAKE_GH_MISSING: '1', FAKE_NPM_LISTED: '' });
        expect(bare.status, bare.stderr).toBe(0);
        expect(bare.stdout).toContain('v0.6.9 has no release; reading it as one with empty notes.');
        expect(bare.stdout).toContain(`##### ${PACKAGE} - :rocket: Release v0.6.9 successful\n\`Version\``);
    });

    /** A history of its own, so what this repository's HEAD carries cannot change a case. */
    function ownHistory(): string {
        const repo = join(dir, 'repo');
        const gitEnv = {
            ...process.env,
            HOME: dir,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 'Dev',
            GIT_AUTHOR_EMAIL: 'dev@example.test',
            GIT_COMMITTER_NAME: 'Dev',
            GIT_COMMITTER_EMAIL: 'dev@example.test',
        };
        execFileSync('git', ['init', '-q', repo], { env: gitEnv });
        execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'Change'], { cwd: repo, env: gitEnv });
        symlinkSync(join(ROOT, '_dev_'), join(repo, '_dev_'));
        copyFileSync(join(ROOT, 'package.json'), join(repo, 'package.json'));
        return repo;
    }

    it('prints the notice a failed release run posts, and posts nothing', () => {
        const r = bash(failure.run!, env(failure), ownHistory());
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toContain('Dry run: a release run that failed posts this to Langsys Logs.');
        expect(JSON.parse(r.stdout.trimEnd().split('\n').pop()!)).toEqual({
            channel_id: '<MATTERMOST_BOT_CHANNEL_ID>',
            message: failureNotice('0.0.0', 'Release', '77'),
        });
        expect(curlCalled()).toBe(false);
    });

    it('builds no notice without a run to link or a job to name: a dry run fails, a real run warns and posts nothing', () => {
        const repo = ownHistory();
        for (const [name, why] of [
            ['GITHUB_RUN_ID', 'no run to link'],
            ['FAILED_JOB', 'no failed job to name'],
        ]) {
            const dry = bash(failure.run!, { ...env(failure), [name]: undefined }, repo);
            expect(dry.status, name).toBe(1);
            expect(dry.stderr).toBe(`announce-release: ${why}\n`);
            const real = bash(
                failure.run!,
                { ...env(failure), ...SECRETS, DRY_RUN: undefined, [name]: undefined },
                repo
            );
            expect(real.status, real.stderr).toBe(0);
            expect(real.stdout).toBe(`::warning::The failed release was not announced in Langsys Logs: ${why}\n`);
            expect(curlCalled()).toBe(false);
        }
    });
});
