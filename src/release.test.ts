// Release on every merge to main (SDK spec REL-2): `_dev_/release-plan.mjs` and
// `_dev_/release-publish.sh`, and how `.github/workflows/publish.yml` runs them with the Langsys
// Logs announcement and the notice of a failed release (REL-1). The scripts run with real git
// against histories built here, with a bare repository as origin, behind stand-ins for npm, gh
// and Mattermost (test-helpers/release-standins.ts). The workflow's jobs run as the runner runs
// them: each step's own `run` text under `bash -e`, with the env and the `if` the workflow
// gives it.
import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    NOT_TO_PRINT,
    PACKAGE,
    REPO,
    ROOT,
    SECRETS,
    announcement,
    failureNotice,
    posts,
    runnerEnv,
    standins,
    workflow,
    type Step,
} from './test-helpers/release-standins';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPTS = ['_dev_/release-plan.mjs', '_dev_/release-publish.sh', '_dev_/announce-release.sh'];
const RUN_ID = '4242';

let dir: string;
let repo: string;
let bin: string;
let clock: number;

const gitEnv = (): Record<string, string> => ({
    PATH: process.env.PATH ?? '',
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
    GIT_AUTHOR_NAME: 'Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.test',
    GIT_COMMITTER_NAME: 'Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.test',
    GIT_AUTHOR_DATE: `${clock} +0000`,
    GIT_COMMITTER_DATE: `${clock} +0000`,
});

function git(...args: string[]): string {
    return execFileSync('git', args, {
        cwd: repo,
        env: gitEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

const head = () => git('rev-parse', 'HEAD');

/** A commit with `message` (written as given, CRs included), a minute after the one before. */
function commit(message: string): string {
    clock += 60;
    const file = join(dir, 'message');
    writeFileSync(file, message);
    git('commit', '--allow-empty', '-q', '--cleanup=verbatim', '-F', file);
    return head();
}

/** A merge commit of `branch` into the current branch, with `message`. */
function merge(branch: string, message: string): string {
    clock += 60;
    const file = join(dir, 'message');
    writeFileSync(file, message);
    git('merge', '-q', '--no-ff', '--cleanup=verbatim', '-F', file, branch);
    return head();
}

/** Puts the release scripts on main, so main already releases on a push. */
function adopt(): string {
    mkdirSync(join(repo, '_dev_'), { recursive: true });
    for (const s of SCRIPTS) {
        copyFileSync(join(ROOT, s), join(repo, s));
        chmodSync(join(repo, s), 0o755);
    }
    git('add', '_dev_');
    return commit('Release every merge to main');
}

beforeEach(() => {
    clock = 1_700_000_000;
    dir = mkdtempSync(join(tmpdir(), 'release-'));
    bin = standins(dir);
    repo = join(dir, 'repo');
    writeFileSync(join(dir, 'gitconfig'), '');
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv() });
    execFileSync('git', ['init', '-q', '--bare', join(dir, 'origin.git')], { env: gitEnv() });
    git('remote', 'add', 'origin', join(dir, 'origin.git'));
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: PACKAGE, version: '0.0.0' }, null, 4)}\n`);
    git('add', 'package.json');
    commit('Start');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The environment a script runs with here. */
function scriptEnv(env: Record<string, string | undefined>): Record<string, string> {
    const base: Record<string, string> = {
        ...gitEnv(),
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_DIR: dir,
        FAKE_NPM_LISTED: '',
        FAKE_MM_BASE: SECRETS.MATTERMOST_BASE_URL,
        FAKE_MM_TOKEN: SECRETS.MATTERMOST_BOT_TOKEN,
        FAKE_MM_CHANNEL: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: RUN_ID,
        RUNNER_TEMP: dir,
        RELEASE_POST_WINDOW: '2',
    };
    for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete base[k];
        else base[k] = v;
    }
    return base;
}

/** Reads a GITHUB_OUTPUT file. */
function outputsOf(file: string): Record<string, string> {
    if (!existsSync(file)) return {};
    return Object.fromEntries(
        readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
    );
}

interface Plan {
    status: number | null;
    log: string;
    out: Record<string, string>;
    summary: string | null;
}

/** Runs the plan on the repository's HEAD. */
function plan(env: Record<string, string | undefined> = {}): Plan {
    const out = join(dir, 'plan-output');
    const summary = join(dir, 'summary.md');
    rmSync(out, { force: true });
    rmSync(summary, { force: true });
    const r = spawnSync('node', [join(ROOT, '_dev_/release-plan.mjs')], {
        cwd: repo,
        encoding: 'utf8',
        env: scriptEnv({ GITHUB_OUTPUT: out, RELEASE_SUMMARY_FILE: summary, GH_TOKEN: 'github-token', ...env }),
    });
    return {
        status: r.status,
        log: r.stdout + r.stderr,
        out: outputsOf(out),
        summary: existsSync(summary) ? readFileSync(summary, 'utf8') : null,
    };
}

/** The version the plan releases, or 'nothing'. */
function released(env: Record<string, string | undefined> = {}): string {
    const p = plan(env);
    expect(p.status, p.log).toBe(0);
    return p.out.release === 'true' ? p.out.version : 'nothing';
}

/** Runs the plan, expecting it to fail before anything is released; returns its error. */
function refused(env: Record<string, string | undefined> = {}): string {
    const p = plan(env);
    expect(p.status, p.log).toBe(1);
    expect(p.out).toEqual({});
    const error = /^::error::(.*)$/m.exec(p.log)?.[1];
    expect(error, p.log).toBeTruthy();
    return error!;
}

/** A push event whose `before` is `sha`. */
function pushEvent(before: string): string {
    const file = join(dir, 'push-event.json');
    writeFileSync(file, JSON.stringify({ ref: 'refs/heads/main', before, after: head() }));
    return file;
}

interface PullRequest {
    number: number;
    body: string | null;
    merge_commit_sha?: string;
    merged_at?: string | null;
}

/** Has the stand-in GitHub list `pr` for commit `sha`: merged by it, unless `pr` says otherwise. */
function listPull(sha: string, pr: PullRequest): void {
    mkdirSync(join(dir, 'pulls'), { recursive: true });
    const record = {
        number: pr.number,
        body: pr.body,
        merge_commit_sha: pr.merge_commit_sha ?? sha,
        merged_at: pr.merged_at === undefined ? '2026-12-11T17:22:31Z' : pr.merged_at,
    };
    writeFileSync(join(dir, 'pulls', `${sha}.json`), JSON.stringify([record]));
}

/** The commits the release looked up on GitHub, in order. */
const lookups = (): string[] =>
    existsSync(join(dir, 'pull-lookups')) ? readFileSync(join(dir, 'pull-lookups'), 'utf8').trim().split('\n') : [];

/**
 * A description as GitHub writes it into a merge commit's body: every line longer than 72 columns
 * broken at its spaces, the lines a break makes losing their indentation. It gives the merge
 * commits of langsys-js-typescript's pull request #7 and langsys-js-vue's #4 from their
 * descriptions exactly (test-helpers/github-wraps).
 */
function wrap72(text: string): string {
    return text
        .split('\n')
        .map((line) => {
            if ([...line].length <= 72) return line;
            const out: string[] = [];
            let current = '';
            for (const word of line.split(' ')) {
                if (current === '') current = word;
                else if ([...`${current} ${word}`].length <= 72) current += ` ${word}`;
                else {
                    out.push(current);
                    current = word;
                }
            }
            out.push(current);
            return out.join('\n');
        })
        .join('\n');
}

/**
 * Merges pull request `number`, as GitHub does: the merge commit's subject is its title and
 * ` (#<number>)`, its body the description wrapped at 72 columns, and GitHub lists the pull
 * request for it, with `listed` as its description now (the description as merged, unless
 * edited since).
 */
function mergePull(
    number: number,
    description: string,
    listed = description,
    body = wrap72(description),
    title = `Change ${number}`
): string {
    const branch = `pull-${number}`;
    git('checkout', '-q', '-B', branch);
    commit(`Work for #${number}`);
    git('checkout', '-q', 'main');
    const sha = merge(branch, `${title} (#${number})\n\n${body}`);
    listPull(sha, { number, body: listed });
    return sha;
}

const FIXTURES = join(ROOT, 'src/test-helpers/github-wraps');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');

// A link no wrap can break, so the word before it stands alone on a line of the merge commit.
const LONG_LINK = `https://example.test/${'a-long-path-segment/'.repeat(3)}end`;

/**
 * A description holding a line of about 200 columns, a nested bullet longer than 72 and a
 * sentence naming `marker`, which GitHub's wrap leaves alone on a line of the merge commit.
 */
function wrappedDescription(marker: string): string {
    return [
        'What changed:',
        '',
        `- ${'A long first bullet that runs on well past the wrap. '.repeat(4).trim()}`,
        `  - ${'A nested bullet that is longer than the wrap allows. '.repeat(2).trim()}`,
        `- This change needs no new version, which a description names as ${marker} ${LONG_LINK}`,
        '',
        '[deploy_summary]',
    ].join('\n');
}

/** A description's notes: without its directive lines and carriage returns, trimmed, as the summary file holds them. */
const notesOf = (description: string): string =>
    `${description
        .replace(/\r/g, '')
        .split('\n')
        .filter((line) => !/^[ \t]*(?:\[[^\]\n]+\][ \t]*)+$/.test(line))
        .join('\n')
        .trim()}\n`;

describe('the version', () => {
    beforeEach(() => {
        adopt();
    });

    it('is a patch of the highest vX.Y.Z tag when no marker is read, whatever other tags start with v', () => {
        commit('One');
        git('tag', 'v4.1.0');
        git('tag', 'v-last-svelte4-compat');
        commit('Two');
        expect(released()).toBe('4.1.1');
    });

    it('counts from the highest version, not the nearest tag', () => {
        commit('One');
        git('tag', 'v4.1.0');
        commit('Two');
        git('tag', 'v4.0.9');
        commit('Three');
        expect(released()).toBe('4.1.1');
    });

    it('compares versions as numbers', () => {
        git('tag', 'v1.9.0');
        commit('One');
        git('tag', 'v1.10.0');
        commit('Two');
        expect(released()).toBe('1.10.1');
    });

    it("takes [bump:minor] on HEAD's last line, with CRLF line ends too; the words in a sentence give a patch", () => {
        git('tag', 'v1.0.0');
        const base = head();
        commit('Add a thing\n\nMore about it.\n[bump:minor]');
        expect(released()).toBe('1.1.0');
        git('reset', '-q', '--hard', base);
        commit('Add a thing\r\n\r\nMore about it.\r\n[bump:minor]\r\n');
        expect(released()).toBe('1.1.0');
        git('reset', '-q', '--hard', base);
        commit('Add a thing\n\nThis is a [bump:minor] change.');
        expect(released()).toBe('1.0.1');
        git('reset', '-q', '--hard', base);
        commit('Add a thing\n\n[bump:minor] this change');
        expect(released()).toBe('1.0.1');
    });

    it('reads markers on any directive line, several on one, with whitespace around them', () => {
        git('tag', 'v1.0.0');
        commit('Add a thing\n\n  [deploy_summary]\t[bump:major]  \nText after.');
        expect(released()).toBe('2.0.0');
    });

    it("lets HEAD's markers decide over those of the commits it brings", () => {
        git('tag', 'v1.0.0');
        const base = head();
        commit('Big\n\n[bump:major]');
        commit('Merge\n\n[bump:patch]');
        expect(released()).toBe('1.0.1');
        git('reset', '-q', '--hard', base);
        commit('Big\n\n[version:2.0.0]');
        commit('Merge\n\n[bump:patch]');
        expect(released()).toBe('1.0.1');
    });

    it('reads the commits since the last version tag when HEAD holds no version marker, highest first', () => {
        git('tag', 'v1.0.0');
        commit('Fix\n\n[bump:patch]');
        commit('Feature\n\n[bump:minor]');
        commit('Merge\n\n[skip notification]');
        expect(released()).toBe('1.1.0');
    });

    it('reads no marker from before the last version tag', () => {
        commit('Old\n\n[bump:major]');
        git('tag', 'v1.0.0');
        commit('New');
        expect(released()).toBe('1.0.1');
    });

    it('releases exactly a [version:X.Y.Z], above every bump beside it', () => {
        git('tag', 'v1.4.2');
        commit('Rewrite\n\n[version:3.0.0] [bump:major]');
        expect(released()).toBe('3.0.0');
    });

    it('releases a [version:X.Y.Z] that stands beside [bump:none], on one line or two', () => {
        git('tag', 'v1.4.2');
        const base = head();
        commit('Rewrite\n\n[bump:none] [version:3.0.0]');
        expect(released()).toBe('3.0.0');
        git('reset', '-q', '--hard', base);
        commit('Rewrite\n\n[version:3.0.0]\n[bump:none]');
        expect(released()).toBe('3.0.0');
    });

    it('starts the numbers below a bump at zero, and keeps those above it', () => {
        git('tag', 'v1.4.2');
        const base = head();
        commit('Big\n\n[bump:major]');
        expect(released()).toBe('2.0.0');
        git('reset', '-q', '--hard', base);
        commit('Feature\n\n[bump:minor]');
        expect(released()).toBe('1.5.0');
        git('reset', '-q', '--hard', base);
        commit('Fix\n\n[bump:patch]');
        expect(released()).toBe('1.4.3');
    });

    it('fails on two different versions among the lines read; one on HEAD settles it', () => {
        git('tag', 'v1.4.2');
        const base = head();
        commit('Both\n\n[version:3.0.0] [version:2.5.0]');
        expect(refused()).toMatch(/more than one version/);
        git('reset', '-q', '--hard', base);
        commit('Both\n\n[version:3.0.0]\n[version:2.5.0]');
        expect(refused()).toMatch(/more than one version/);
        git('reset', '-q', '--hard', base);
        commit('One\n\n[version:3.0.0]');
        commit('Two\n\n[version:2.5.0]');
        commit('Merge');
        expect(refused()).toMatch(/more than one version/);
        git('reset', '-q', '--hard', 'HEAD^');
        commit('Merge\n\n[version:3.0.0]');
        expect(released()).toBe('3.0.0');
        // The same version twice is one version.
        git('reset', '-q', '--hard', base);
        commit('Again\n\n[version:3.0.0] [version:3.0.0]');
        expect(released()).toBe('3.0.0');
    });

    it('fails on a version not above the last version tag', () => {
        git('tag', 'v1.4.2');
        const base = head();
        for (const v of ['1.4.2', '1.4.1', '0.9.9']) {
            git('reset', '-q', '--hard', base);
            commit(`Back\n\n[version:${v}]`);
            expect(refused(), v).toMatch(
                new RegExp(`\\[version:${v.replaceAll('.', '\\.')}\\] is not above the last version, 1\\.4\\.2`)
            );
        }
    });

    it('fails on a version npm already lists, or one below it, and publishes nothing', () => {
        git('tag', 'v1.4.2');
        commit('Next');
        expect(refused({ FAKE_NPM_LISTED: '1.4.2 1.4.3' })).toMatch(
            /1\.4\.3 is not above 1\.4\.3, which npm already lists/
        );
        expect(refused({ FAKE_NPM_LISTED: '1.5.0' })).toMatch(/not above 1\.5\.0/);
        expect(released({ FAKE_NPM_LISTED: '1.4.3-beta.1' })).toBe('1.4.3');
        expect(released({ FAKE_NPM_LISTED: '1.4.2 1.4.2-rc.1 0.1.0' })).toBe('1.4.3');
        expect(existsSync(join(dir, 'published'))).toBe(false);
        // It asks npm for every version, so a version one dist-tag hides still counts.
        expect(readFileSync(join(dir, 'npm.log'), 'utf8')).toContain(`view ${PACKAGE} versions --json`);
    });

    it('fails when npm cannot say which versions it lists', () => {
        git('tag', 'v1.4.2');
        commit('Next');
        expect(refused({ FAKE_NPM_DOWN: '1' })).toMatch(/npm's list of .* versions could not be read/);
    });

    it('takes a package npm does not know as having no versions', () => {
        git('tag', 'v1.4.2');
        commit('Next');
        expect(released({ FAKE_NPM_UNKNOWN: '1' })).toBe('1.4.3');
        expect(released({ FAKE_NPM_LISTED: '' })).toBe('1.4.3');
    });

    it('fails on a marker that is not a version marker, on a line read for the version', () => {
        git('tag', 'v1.0.0');
        const base = head();
        for (const marker of [
            '[version:2.0.0-beta.1]',
            '[version:2.03.0]',
            '[version:2.0]',
            '[bump:minro]',
            '[bump:]',
            '[Bump:Minor]',
            '[BUMP:NONE]',
            '[Version:2.0.0]',
            '[ bump:minor]',
            '[bump: minor]',
            '[version :2.0.0]',
        ]) {
            git('reset', '-q', '--hard', base);
            commit(`Change\n\n${marker}`);
            expect(refused(), marker).toContain(`${marker} on HEAD's directive lines is not a version marker`);
        }
        // On an earlier commit it fails only while HEAD holds no version marker of its own.
        git('reset', '-q', '--hard', base);
        commit('Change\n\n[bump:minro]');
        commit('Merge');
        expect(refused()).toContain(
            '[bump:minro] on a directive line of a commit since v1.0.0 is not a version marker'
        );
        commit('Merge\n\n[bump:minor]');
        expect(released()).toBe('1.1.0');
    });

    it('releases nothing with [bump:none] on HEAD; on an earlier commit, it is taken out', () => {
        git('tag', 'v1.0.0');
        commit('Hold\n\n[bump:none]');
        const p = plan();
        expect(p.status, p.log).toBe(0);
        expect(p.out).toEqual({ release: 'false' });
        expect(p.summary).toBeNull();
        commit('Feature\n\n[bump:minor]');
        commit('Release them');
        expect(released()).toBe('1.1.0');
    });

    it('releases nothing for a HEAD a later release already holds, and fails for one it does not', () => {
        git('tag', 'v1.0.0');
        const earlier = commit('One');
        commit('Two');
        git('tag', 'v1.0.1');
        git('checkout', '-q', '--detach', earlier);
        const p = plan();
        expect(p.status, p.log).toBe(0);
        expect(p.out).toEqual({ release: 'false' });
        expect(p.log).toContain('v1.0.1, released from a later commit, already holds this one');
        git('checkout', '-q', '--detach', 'v1.0.0');
        commit('Elsewhere');
        expect(refused()).toMatch(/v1\.0\.1, is on a commit HEAD neither reaches nor precedes/);
    });

    it('releases a HEAD that carries a version tag again as that version, whatever its markers say', () => {
        git('tag', 'v1.0.0');
        commit('Feature\n\n[bump:minor]');
        git('tag', 'v1.0.1');
        expect(released({ FAKE_NPM_LISTED: '1.0.1 1.0.2' })).toBe('1.0.1');
        expect(plan().log).toContain('HEAD already carries v1.0.1');
        // Its notes are the commits since the version before it.
        expect(plan().summary).toBe('- Feature\n');
        commit('Bad\n\n[bump:minro]');
        git('tag', 'v1.0.2');
        expect(released()).toBe('1.0.2');
    });

    it('fails a re-run before its publish when npm lacks its version and lists a higher one', () => {
        // Only a tag pushed by hand calls for this: npm publishes below its highest version
        // only under another dist-tag.
        git('tag', 'v1.0.0');
        commit('Next');
        git('tag', 'v1.0.1');
        expect(refused({ FAKE_NPM_LISTED: '1.0.0 1.1.0' })).toMatch(/1\.0\.1.*1\.1\.0/);
        // With the version listed, the re-run publishes nothing, so a higher one stands in nothing's way.
        expect(released({ FAKE_NPM_LISTED: '1.0.0 1.0.1 1.1.0' })).toBe('1.0.1');
        expect(released({ FAKE_NPM_LISTED: '1.0.0' })).toBe('1.0.1');
    });

    it('marks a release GitHub latest only when no higher version tag exists', () => {
        git('tag', 'v1.0.0');
        commit('Next');
        expect(plan().out.latest).toBe('true');
        git('tag', 'v1.0.1');
        commit('Later');
        git('tag', 'v1.0.2');
        git('checkout', '-q', '--detach', 'v1.0.1');
        expect(plan().out).toMatchObject({ version: '1.0.1', latest: 'false' });
    });
});

describe('the first release', () => {
    beforeEach(() => {
        adopt();
    });

    it('needs a [version:X.Y.Z] when no version tag exists, and gives it the newest 15 subjects', () => {
        for (let i = 1; i <= 20; i++) commit(`Change ${i}`);
        expect(refused()).toMatch(/No version tag exists/);
        commit('Feature\n\n[bump:minor]');
        expect(refused()).toMatch(/No version tag exists/);
        commit('First\n\n[version:0.1.0]');
        const p = plan();
        expect(p.out).toMatchObject({ release: 'true', version: '0.1.0', tag: 'v0.1.0' });
        expect(p.summary).toBe(
            ['- First', '- Feature', ...Array.from({ length: 13 }, (_, i) => `- Change ${20 - i}`)].join('\n') + '\n'
        );
    });

    it('merges with [bump:none] and releases nothing', () => {
        commit('Hold\n\n[bump:none]');
        expect(plan().out).toEqual({ release: 'false' });
    });
});

describe('a push before the first release on a merge', () => {
    // v1.0.0 was released before release on merge: its commit holds no plan script.
    beforeEach(() => {
        commit('Old');
        git('tag', 'v1.0.0');
        commit('Breaking, merged unreleased');
    });
    const HELD = /v1\.0\.0, was not released on a merge/;

    it('needs [bump:none] or [version:X.Y.Z] on its HEAD, as the merge that adds the workflow', () => {
        git('checkout', '-q', '-b', 'release-on-merge');
        adopt();
        commit('Document it');
        git('checkout', '-q', 'main');
        const base = head();
        merge('release-on-merge', 'Release every merge to main');
        expect(refused()).toMatch(HELD);
        git('reset', '-q', '--hard', base);
        merge('release-on-merge', 'Release every merge to main\n\n[version:2.0.0]');
        expect(released()).toBe('2.0.0');
        git('reset', '-q', '--hard', base);
        merge('release-on-merge', 'Release every merge to main\n\n[bump:none]');
        expect(released()).toBe('nothing');
        // A [version:X.Y.Z] on a commit it brings does not stand in for its own.
        git('reset', '-q', '--hard', base);
        git('checkout', '-q', 'release-on-merge');
        commit('Say the version\n\n[version:2.0.0]');
        git('checkout', '-q', 'main');
        merge('release-on-merge', 'Release every merge to main');
        expect(refused()).toMatch(HELD);
    });

    it('holds every push after it too, until a release is made on a merge; then markers version them', () => {
        adopt();
        // The push that adds the workflow, a direct push of several commits, fails.
        commit('Second commit of the push');
        expect(refused()).toMatch(HELD);
        // Its run failed, so a [bump:minor] merge after it is held alike, and so is one after a
        // [bump:none] hold.
        commit('Feature\n\n[bump:minor]');
        expect(refused()).toMatch(HELD);
        commit('Hold\n\n[bump:none]');
        expect(released()).toBe('nothing');
        commit('Another feature\n\n[bump:minor]');
        expect(refused()).toMatch(HELD);
        commit('Release them\n\n[version:2.0.0]');
        expect(released()).toBe('2.0.0');
        // The run tags its HEAD, which holds the plan script: from there, markers version a push.
        git('tag', 'v2.0.0');
        commit('Fix');
        expect(released()).toBe('2.0.1');
    });

    it('holds a repository whose publish workflow already ran on a published release, as before it adopted', () => {
        mkdirSync(join(repo, '.github/workflows'), { recursive: true });
        writeFileSync(join(repo, '.github/workflows/publish.yml'), 'on:\n  release:\n    types: [published]\n');
        git('add', '.github');
        commit('Publish on a published release');
        git('tag', 'v1.1.0');
        adopt();
        expect(refused()).toMatch(/v1\.1\.0, was not released on a merge/);
        commit('Release them\n\n[version:2.0.0]');
        expect(released()).toBe('2.0.0');
    });
});

describe('the summary', () => {
    beforeEach(() => {
        adopt();
        git('tag', 'v1.0.0');
    });

    it("is HEAD's body without its directive lines and carriage returns with [deploy_summary] on HEAD", () => {
        commit('Inside');
        commit(
            'Release the thing (#12)\r\n\r\nWhat changed:\r\n\r\n- one\r\n- two [bump:minor] in a sentence\r\n\r\n[bump:minor] [deploy_summary]\r\n'
        );
        const p = plan();
        expect(p.out.version).toBe('1.1.0');
        expect(p.summary).toBe('What changed:\n\n- one\n- two [bump:minor] in a sentence\n');
    });

    it('falls back to the subjects when [deploy_summary] leaves nothing, or stands only on an earlier commit', () => {
        commit('Inside\n\n[deploy_summary]\nA body.');
        commit('Release (#13)\n\n[deploy_summary]\n[bump:patch]');
        expect(plan().summary).toBe('- Release (#13)\n- Inside\n');
        commit('Next');
        expect(plan().summary).toBe('- Next\n- Release (#13)\n- Inside\n');
    });

    it('lists the subjects since the last version tag, newest first, without merges or [skip changelog] commits', () => {
        commit('Before the branch');
        git('checkout', '-q', '-b', 'feature');
        commit('Branch work');
        commit('Quiet\n\n[skip changelog]');
        commit('Says [skip changelog] in a sentence');
        commit('[skip changelog]');
        commit('Release v9.9.9');
        commit('[bump:minor] subject');
        commit('[version:5.0.0] subject');
        git('checkout', '-q', 'main');
        commit('On main');
        merge('feature', 'Merge branch feature');
        const p = plan();
        expect(p.status, p.log).toBe(0);
        expect(p.summary).toBe(
            ['- On main', '- Says [skip changelog] in a sentence', '- Branch work', '- Before the branch'].join('\n') +
                '\n'
        );
    });

    it('keeps at most 15 subjects', () => {
        for (let i = 1; i <= 17; i++) commit(`Change ${i}`);
        expect(plan().summary!.trimEnd().split('\n')).toHaveLength(15);
        expect(plan().summary!.startsWith('- Change 17\n')).toBe(true);
    });

    it('goes to its file and is printed, never into an output', () => {
        commit('A subject only this summary holds');
        const p = plan();
        expect(Object.keys(p.out).sort()).toEqual(['latest', 'notify', 'release', 'tag', 'version']);
        expect(JSON.stringify(p.out)).not.toContain('only this summary');
        expect(p.log).toContain('Summary:\n- A subject only this summary holds');
    });

    it('prints a summary holding a workflow command between ::stop-commands:: and a new end token', () => {
        commit('Notes\n\n[deploy_summary]\n::error::x');
        const tokens = [1, 2].map(() => {
            const lines = plan({ GITHUB_ACTIONS: 'true' }).log.split('\n');
            const stop = lines.findIndex((l) => l.startsWith('::stop-commands::'));
            const token = lines[stop]?.slice('::stop-commands::'.length);
            expect(stop).toBeGreaterThanOrEqual(0);
            expect(lines.indexOf('::error::x')).toBeGreaterThan(stop);
            expect(lines.indexOf(`::${token}::`)).toBeGreaterThan(lines.indexOf('::error::x'));
            return token;
        });
        expect(tokens[0]).toMatch(/\S{16,}/);
        expect(tokens[0]).not.toBe(tokens[1]);
    });
});

describe('the announcement', () => {
    beforeEach(() => {
        adopt();
        git('tag', 'v1.0.0');
    });

    it('is skipped by [skip notification] on HEAD, unless [notify] stands beside it', () => {
        commit('Quiet\n\n[skip notification]');
        expect(plan().out.notify).toBe('false');
        commit('Loud\n\n[skip notification]\n[notify]');
        expect(plan().out.notify).toBe('true');
    });

    it('is never skipped by a marker on an earlier commit, or one in a sentence', () => {
        commit('Quiet\n\n[skip notification]');
        commit('Merge');
        expect(plan().out.notify).toBe('true');
        commit('Merge, with [skip notification] in a sentence');
        expect(plan().out.notify).toBe('true');
    });
});

describe("a pull request's dry run", () => {
    /** GitHub's test merge of a branch into main, as a pull request's run checks it out. */
    function testMerge(): string {
        const base = head();
        git('checkout', '-q', '--detach', base);
        merge('feature', 'Merge 1234abcd into 5678efab');
        return base;
    }

    function prEvent(title: string, body: string | null, base: string, number: number | null = 31): string {
        const file = join(dir, 'pr-event.json');
        writeFileSync(
            file,
            JSON.stringify({ action: 'edited', pull_request: { number, title, body, base: { sha: base } } })
        );
        return file;
    }

    it("reads the merge as GitHub writes it from the pull request, and prints what it would release", () => {
        adopt();
        git('tag', 'v1.0.0');
        git('checkout', '-q', '-b', 'feature');
        commit('Branch work');
        git('checkout', '-q', 'main');
        commit('Already on main');
        const base = testMerge();
        const p = plan({
            DRY_RUN: '1',
            GITHUB_OUTPUT: undefined,
            GITHUB_EVENT_PATH: prEvent('Add a feature', 'What it does.\r\n\r\n[bump:minor] [deploy_summary]\r\n', base),
        });
        expect(p.status, p.log).toBe(0);
        expect(p.log).toContain('Dry run: this merge releases 1.1.0');
        expect(p.log).toContain('Summary:\nWhat it does.');
        const subjects = plan({ DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent('Add a feature', null, base) });
        expect(subjects.log).toContain('Dry run: this merge releases 1.0.1');
        expect(subjects.log).toContain('Summary:\n- Already on main\n- Branch work');
        expect(existsSync(join(dir, 'published'))).toBe(false);
        expect(git('tag', '--list')).toBe('v1.0.0');
    });

    it('fails on a wrong marker before the merge, and holds a pull request to its marker until a release on a merge', () => {
        // v0.9.0 was released before release on merge: its commit holds no plan script.
        git('tag', 'v0.9.0');
        git('checkout', '-q', '-b', 'feature');
        adopt();
        git('checkout', '-q', 'main');
        const base = testMerge();
        const dry = (title: string, body: string) => ({ DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent(title, body, base) });
        expect(refused(dry('Adopt', 'No marker.'))).toMatch(/v0\.9\.0, was not released on a merge/);
        expect(released(dry('Adopt', '[bump:none]'))).toBe('nothing');
        expect(released(dry('Adopt', '[version:1.0.0]'))).toBe('1.0.0');
        expect(refused(dry('Typo', '[bump:minro]'))).toContain('[bump:minro]');
    });

    it('fails with no pull request to read, or one without its number', () => {
        adopt();
        expect(refused({ DRY_RUN: '1', GITHUB_EVENT_PATH: undefined })).toMatch(
            /reads the pull request from the event file/
        );
        expect(refused({ DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent('Adopt', '[bump:none]', head(), null) })).toMatch(
            /has no number/
        );
    });

    it("reads the title as the merge's subject, `<title> (#<number>)`: a title of markers alone gives a patch, as on the merge", () => {
        adopt();
        git('tag', 'v1.0.0');
        const main = head();
        git('checkout', '-q', '-b', 'feature');
        commit('Branch work');
        git('checkout', '-q', 'main');
        const base = testMerge();
        const dry = { DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent('[bump:none]', 'Notes.\n\n[deploy_summary]', base) };
        expect(released(dry)).toBe('1.0.1');
        // The merge GitHub makes of it: its subject is `[bump:none] (#31)`.
        git('checkout', '-q', 'main');
        git('reset', '-q', '--hard', main);
        mergePull(31, 'Notes.\n\n[deploy_summary]', undefined, undefined, '[bump:none]');
        expect(git('log', '-1', '--format=%s')).toBe('[bump:none] (#31)');
        expect(released()).toBe('1.0.1');
    });

    it('reads a sentence naming a marker as a sentence, as the merge will, though the wrap leaves the marker alone', () => {
        adopt();
        git('tag', 'v1.0.0');
        git('checkout', '-q', '-b', 'feature');
        commit('Branch work');
        git('checkout', '-q', 'main');
        const base = testMerge();
        const description = wrappedDescription('[bump:none]');
        const p = plan({ DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent('Add a feature', description, base) });
        expect(p.status, p.log).toBe(0);
        expect(p.log).toContain('Dry run: this merge releases 1.0.1');
        expect(p.summary).toBe(notesOf(description));
    });

    it('fails on a directive line over 72 code points, its indentation counted, which the merge commit would hold split', () => {
        adopt();
        git('tag', 'v1.0.0');
        git('checkout', '-q', '-b', 'feature');
        commit('Branch work');
        git('checkout', '-q', 'main');
        const base = testMerge();
        const line = (length: number, letter = 'n') => `[bump:minor] [deploy_summary] [${letter.repeat(length - 32)}]`;
        expect([...line(73)]).toHaveLength(73);
        const dry = (body: string) => ({ DRY_RUN: '1', GITHUB_EVENT_PATH: prEvent('Add a feature', body, base) });
        expect(released(dry(`Notes.\n\n${line(72)}`))).toBe('1.1.0');
        expect(refused(dry(`Notes.\n\n${line(73)}`))).toMatch(/directive line of the description is 73 characters long, over 72/);
        // Its indentation counts; a carriage return does not.
        expect(released(dry(`Notes.\n\n  ${line(70)}`))).toBe('1.1.0');
        expect(refused(dry(`Notes.\n\n  ${line(71)}`))).toMatch(/73 characters long/);
        expect(released(dry(`Notes.\r\n\r\n${line(72)}\r\n`))).toBe('1.1.0');
        expect(refused(dry(`Notes.\r\n\r\n${line(73)}\r\n`))).toMatch(/73 characters long/);
        // Code points, not UTF-16 units: each of these letters is two units.
        expect(line(72, '\u{1d52b}')).toHaveLength(72 + 40);
        expect(released(dry(`Notes.\n\n${line(72, '\u{1d52b}')}`))).toBe('1.1.0');
        expect(refused(dry(`Notes.\n\n${line(73, '\u{1d52b}')}`))).toMatch(/73 characters long/);
        // A line of the description that is no directive line may run as long as it likes.
        expect(released(dry(`${'Notes. '.repeat(30)}\n\n[bump:minor]`))).toBe('1.1.0');
    });
});

describe("a commit's text", () => {
    beforeEach(() => {
        adopt();
    });

    it("is GitHub's merged pull request's description, not the merge commit GitHub wrote from it", () => {
        const base = head();
        for (const [name, tag, version] of [
            ['core7', 'v0.7.7', '0.7.8'],
            ['vue4', 'v0.3.0', '0.3.1'],
        ]) {
            git('reset', '-q', '--hard', base);
            for (const t of git('tag', '--list').split('\n').filter(Boolean)) git('tag', '-d', t);
            git('tag', tag);
            const description = fixture(`${name}-description.txt`);
            const body = fixture(`${name}-body.txt`);
            // The real pair: the merge commit holds the description as this test's wrap gives it.
            expect(wrap72(description.replace(/\r/g, '')).trimEnd(), name).toBe(body.trimEnd());
            const sha = mergePull(7, description, description, body);
            const p = plan();
            expect(p.status, p.log).toBe(0);
            expect(p.out.version, name).toBe(version);
            expect(p.summary, name).toBe(notesOf(description));
            expect(lookups(), name).toContain(sha);
        }
    });

    it('gives the notes as written and reads no marker the wrap left alone on a line, on HEAD and on an earlier merge', () => {
        git('tag', 'v1.0.0');
        const base = head();
        const description = wrappedDescription('[bump:none]');
        expect(wrap72(description).split('\n')).toContain('[bump:none]');
        mergePull(10, description);
        const p = plan();
        expect(p.status, p.log).toBe(0);
        expect(p.out.version).toBe('1.0.1');
        expect(p.summary).toBe(notesOf(description));
        // With no version marker on HEAD, an earlier merge's markers are read through its pull request too.
        git('reset', '-q', '--hard', base);
        expect(wrap72(wrappedDescription('[bump:major]')).split('\n')).toContain('[bump:major]');
        const earlier = mergePull(11, wrappedDescription('[bump:major]'));
        commit('Next');
        expect(released()).toBe('1.0.1');
        expect(lookups()).toContain(earlier);
    });

    it('is the description as it stands when the run reads it, an edit after the merge included, on HEAD and on an earlier merge', () => {
        git('tag', 'v1.0.0');
        const base = head();
        const description = wrappedDescription('[bump:major]');
        const edited = `${description.replace('What changed:', 'What changes:')}\n[bump:minor]`;
        mergePull(12, description, edited);
        let p = plan();
        expect(p.status, p.log).toBe(0);
        expect(p.out.version).toBe('1.1.0');
        expect(p.summary).toBe(notesOf(edited));
        // An edit of whitespace alone that stands a marker on a line of its own makes it count.
        git('reset', '-q', '--hard', base);
        const sentence = 'What changed:\n\nThis names [bump:minor] in a sentence.\n\n[deploy_summary]';
        mergePull(14, sentence, sentence.replace(' [bump:minor] ', '\n[bump:minor]\n'));
        p = plan();
        expect(p.out.version).toBe('1.1.0');
        expect(p.summary).toBe('What changed:\n\nThis names\nin a sentence.\n');
        // An earlier merge since the tag: its description as it stands, where the wrap left [bump:major] alone.
        git('reset', '-q', '--hard', base);
        mergePull(13, description, edited);
        commit('Next');
        expect(released()).toBe('1.1.0');
    });

    it('is the body for a commit no pull request merged: a direct push, a commit on a branch, an open pull request', () => {
        git('tag', 'v1.0.0');
        const base = head();
        const pushed = commit('Fix\n\n[bump:minor]');
        expect(released()).toBe('1.1.0');
        expect(lookups()).toEqual([pushed]);
        git('reset', '-q', '--hard', base);
        const onBranch = commit('Fix\n\n[bump:minor]');
        listPull(onBranch, { number: 15, body: 'Something else', merge_commit_sha: 'f'.repeat(40) });
        expect(released()).toBe('1.1.0');
        git('reset', '-q', '--hard', base);
        const open = commit('Fix\n\n[bump:minor]');
        listPull(open, { number: 16, body: 'Something else', merged_at: null });
        expect(released()).toBe('1.1.0');
    });

    it('looks up only a commit whose body holds a directive line, and fails when the lookup fails', () => {
        git('tag', 'v1.0.0');
        commit('A plain change');
        commit('[bump:minor] on the subject line');
        expect(released({ FAKE_GH_PULLS_DOWN: '1' })).toBe('1.0.1');
        commit('[bump:minor]');
        expect(released({ FAKE_GH_PULLS_DOWN: '1' })).toBe('1.1.0');
        expect(lookups()).toEqual([]);
        commit('Fix\n\n[bump:minor]');
        expect(refused({ FAKE_GH_PULLS_DOWN: '1' })).toMatch(/pull requests/);
        expect(refused({ GH_TOKEN: undefined })).toMatch(/pull requests/);
    });

    it('reads the subject line as it is: a direct push whose subject is [bump:none] releases nothing', () => {
        git('tag', 'v1.0.0');
        commit('[bump:none]');
        expect(released()).toBe('nothing');
    });

    it('counts a directive line inside a fenced code block, as the deploy script reads it', () => {
        git('tag', 'v1.0.0');
        commit('Docs\n\nTo hold a merge, end its description with:\n\n```\n[bump:minor]\n```');
        expect(released()).toBe('1.1.0');
    });
});

describe('publishing', () => {
    beforeEach(() => {
        adopt();
        git('tag', 'v1.0.0');
        git('push', '-q', 'origin', 'main', 'v1.0.0');
    });

    function publish(version: string, env: Record<string, string | undefined> = {}) {
        const file = join(dir, 'release-summary.md');
        if (!existsSync(file)) writeFileSync(file, '- The summary\n');
        const r = spawnSync('bash', ['-e', join(ROOT, '_dev_/release-publish.sh')], {
            cwd: repo,
            encoding: 'utf8',
            env: scriptEnv({ RELEASE_VERSION: version, RELEASE_SUMMARY_FILE: file, GH_TOKEN: 'github-token', ...env }),
        });
        return { status: r.status, log: r.stdout + r.stderr };
    }

    const originTags = () =>
        execFileSync('git', ['ls-remote', '--tags', join(dir, 'origin.git')], { encoding: 'utf8' })
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split('\t') as [string, string]);
    const published = () => (existsSync(join(dir, 'published')) ? readFileSync(join(dir, 'published'), 'utf8') : '');
    const releases = () => (existsSync(join(dir, 'releases')) ? readFileSync(join(dir, 'releases'), 'utf8') : '');

    it('publishes the version written into package.json, then pushes the tag on HEAD, then makes the release from the summary file', () => {
        commit('Next');
        const r = publish('1.0.1');
        expect(r.status, r.log).toBe(0);
        expect(published()).toBe('1.0.1\n');
        expect(originTags()).toContainEqual([head(), 'refs/tags/v1.0.1']);
        const args = readFileSync(join(dir, 'release-create.args'), 'utf8').trimEnd().split('\n');
        expect(args.slice(0, 3)).toEqual(['release', 'create', 'v1.0.1']);
        expect(args).toEqual(
            expect.arrayContaining(['--verify-tag', '--target', head(), '--notes-file', '--latest=true'])
        );
        expect(args).not.toContain('--notes');
        expect(readFileSync(join(dir, 'notes-v1.0.1'), 'utf8')).toBe('- The summary\n');
    });

    it('commits nothing: the version lives in its tag', () => {
        const before = commit('Next');
        expect(publish('1.0.1').status).toBe(0);
        expect(head()).toBe(before);
        expect(git('show', 'HEAD:package.json')).toContain('"version": "0.0.0"');
        expect(
            execFileSync('git', ['rev-parse', 'main'], { cwd: join(dir, 'origin.git'), encoding: 'utf8' }).trim()
        ).not.toBe(before);
    });

    it('pushes no tag and makes no release when the publish fails', () => {
        commit('Next');
        const r = publish('1.0.1', { FAKE_NPM_PUBLISH_FAIL: '1' });
        expect(r.status).not.toBe(0);
        expect(originTags().map(([, t]) => t)).toEqual(['refs/tags/v1.0.0']);
        expect(git('tag', '--list', 'v1.0.1')).toBe('');
        expect(releases()).toBe('');
    });

    it('on a re-run of a tagged HEAD, publishes only what npm lacks and makes the release only if the tag has none', () => {
        commit('Next');
        git('tag', 'v1.0.1');
        git('push', '-q', 'origin', 'v1.0.1');
        writeFileSync(join(dir, 'releases'), 'v1.0.1\n');
        let r = publish('1.0.1', { FAKE_NPM_LISTED: '1.0.1' });
        expect(r.status, r.log).toBe(0);
        expect(published()).toBe('');
        expect(existsSync(join(dir, 'release-create.args'))).toBe(false);
        // The release missing: it is made, and not marked latest when a higher version exists.
        writeFileSync(join(dir, 'releases'), '');
        r = publish('1.0.1', { FAKE_NPM_LISTED: '1.0.1', RELEASE_LATEST: 'false' });
        expect(r.status, r.log).toBe(0);
        expect(published()).toBe('');
        expect(releases()).toBe('v1.0.1\n');
        expect(readFileSync(join(dir, 'release-create.args'), 'utf8')).toContain('\n--latest=false\n');
        // A run that published and failed before its tag: the tag pushed by hand, the re-run makes the release.
        commit('Later');
        git('tag', 'v1.0.2');
        git('push', '-q', 'origin', 'v1.0.2');
        r = publish('1.0.2', { FAKE_NPM_LISTED: '1.0.1 1.0.2' });
        expect(r.status, r.log).toBe(0);
        expect(published()).toBe('');
        expect(releases()).toBe('v1.0.1\nv1.0.2\n');
        // npm lacking the version: it is published.
        commit('Latest');
        git('tag', 'v1.0.3');
        git('push', '-q', 'origin', 'v1.0.3');
        r = publish('1.0.3', { FAKE_NPM_LISTED: '' });
        expect(r.status, r.log).toBe(0);
        expect(published()).toBe('1.0.3\n');
    });

    it('fails before its publish, and pushes no tag, for a version npm lists on a HEAD without its tag', () => {
        commit('Next');
        const r = publish('1.0.1', { FAKE_NPM_LISTED: '1.0.1' });
        expect(r.status).toBe(1);
        expect(r.log).toMatch(/^::error::npm already lists .*1\.0\.1, and HEAD has no v1\.0\.1/m);
        expect(published()).toBe('');
        expect(originTags().map(([, t]) => t)).toEqual(['refs/tags/v1.0.0']);
    });

    it('fails for a tag on another commit, and when npm cannot be asked', () => {
        commit('Next');
        git('tag', 'v1.0.1');
        commit('Other');
        expect(publish('1.0.1').log).toMatch(/^::error::v1\.0\.1 is already a tag, on another commit/m);
        expect(publish('1.0.2', { FAKE_NPM_DOWN: '1' }).log).toMatch(/^::error::npm could not be asked/m);
        expect(published()).toBe('');
    });
});

// The workflow's jobs, run here as the runner runs them.

const PUBLISH_YML = workflow('publish.yml');
const JOBS = PUBLISH_YML.jobs;
const lastStep = (job: { steps: Step[] }): Step => job.steps[job.steps.length - 1];

/** Evaluates a step's `if` as the runner does, for the forms this workflow uses. */
function condition(
    expression: string | undefined,
    failed: boolean,
    outputs: Record<string, Record<string, string>>
): boolean {
    if (expression === undefined) return !failed;
    const terms = expression
        .replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, '')
        .split('&&')
        .map((t) => t.trim());
    let status = !failed;
    let result = true;
    for (const term of terms) {
        if (term === 'success()') continue;
        if (term === 'failure()') {
            status = failed;
            continue;
        }
        const m = /^steps\.(\w+)\.outputs\.(\w+) == '([^']*)'$/.exec(term);
        expect(m, `a condition the test can read: ${term}`).not.toBeNull();
        result &&= (outputs[m![1]]?.[m![2]] ?? '') === m![3];
    }
    return status && result;
}

interface JobRun {
    failed: boolean;
    outputs: Record<string, Record<string, string>>;
    log: string;
}

/** Runs a job's `run` steps in the repository; `uses` steps are the runner's own. */
function runJob(steps: Step[], values: Record<string, string>, env: Record<string, string | undefined> = {}): JobRun {
    const outputs: Record<string, Record<string, string>> = {};
    let failed = false;
    let log = '';
    steps.forEach((step, i) => {
        if (!step.run || !condition(step.if, failed, outputs)) return;
        const stepValues: Record<string, string> = { ...values, 'runner.temp': dir, 'github.token': 'github-token' };
        for (const [id, out] of Object.entries(outputs)) {
            for (const [k, v] of Object.entries(out)) stepValues[`steps.${id}.outputs.${k}`] = v;
        }
        const output = join(dir, `step-output-${i}`);
        writeFileSync(output, '');
        const r = spawnSync('bash', ['-e', '-c', step.run], {
            cwd: repo,
            encoding: 'utf8',
            timeout: 60_000,
            env: scriptEnv({
                GITHUB_ACTIONS: 'true',
                GITHUB_OUTPUT: output,
                ...env,
                ...runnerEnv(step.env ?? {}, stepValues),
            }),
        });
        log += `--- ${step.name ?? step.run}\n${r.stdout}${r.stderr}`;
        if (step.id) outputs[step.id] = outputsOf(output);
        if (r.status !== 0 && !step['continue-on-error']) failed = true;
    });
    return { failed, outputs, log };
}

/** The release job's run on the repository's HEAD, pushed onto `before`. */
function releaseRun(before: string, env: Record<string, string | undefined> = {}): JobRun {
    return runJob(JOBS.release.steps, {}, { GITHUB_EVENT_PATH: pushEvent(before), ...env });
}

/** The value of the failure notice's env expressions, given the jobs' results. */
function needsValues(ci: string, release: string, version = ''): Record<string, string> {
    const values: Record<string, string> = { 'needs.release.outputs.version': version };
    for (const v of Object.values(lastStep(JOBS['failure-notice']).env as Record<string, string>)) {
        const m = /^\$\{\{ needs\.(\w+)\.result == '(\w+)' && '([^']*)' \|\| '([^']*)' \}\}$/.exec(v);
        if (m) values[v.slice(4, -3)] = ({ ci, release } as Record<string, string>)[m[1]] === m[2] ? m[3] : m[4];
    }
    return values;
}

describe('the release documentation', () => {
    // Every release is a merge's run. A version published or a GitHub release made by hand puts a
    // version on npm, or a tag on main, that the next run counts from.
    const BY_HAND = [
        /^npm publish\b/,
        /^npm run release\b/,
        /(^|[\s/])publish\.sh\b/,
        /^gh release (create|edit|upload)\b/,
        /-X POST\b.*\/releases\b/,
        /^gh api\b.*\/releases\b.*\s-[fF]\s/,
    ];

    it('shows no command that publishes to npm or makes a GitHub release by hand', () => {
        const docs = execFileSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf8' })
            .split('\n')
            .filter((f) => f && f !== 'CHANGELOG.md' && !/^(contract-fixture|vectors)\//.test(f))
            .filter((f) => existsSync(join(ROOT, f)));
        const commands: [string, string][] = [];
        for (const doc of docs) {
            let fenced = false;
            for (const line of readFileSync(join(ROOT, doc), 'utf8')
                .replace(/\\\n\s*/g, ' ')
                .split('\n')) {
                if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
                else if (fenced) commands.push([doc, line.trim()]);
            }
        }
        // The control: the publishing guide's own command is read.
        expect(commands).toContainEqual(['_dev_/PUBLISHING.md', 'DRY_RUN=1 _dev_/announce-release.sh vX.Y.Z']);
        expect(commands.filter(([, c]) => BY_HAND.some((p) => p.test(c)))).toEqual([]);
    });
});

describe('the stand-ins', () => {
    // The release tests count as evidence only while each stand-in refuses every call but the
    // one a release run makes (SDK spec CONF-2), so the calls a script gets wrong fail here.
    const call = (cmd: string, args: string[], env: Record<string, string | undefined> = {}) => {
        const r = spawnSync(join(bin, cmd), args, {
            cwd: repo,
            env: scriptEnv({ GH_TOKEN: 'github-token', FAKE_NPM_LISTED: '1.0.0', ...env }),
            encoding: 'utf8',
        });
        return { status: r.status, out: r.stdout };
    };

    it("npm answers this package's versions from the registry, and refuses every other call", () => {
        const view = ['view', `${PACKAGE}@1.0.0`, 'version', '--prefer-online'];
        expect(call('npm', ['view', PACKAGE, 'versions', '--json', '--prefer-online'])).toEqual({
            status: 0,
            out: '"1.0.0"\n',
        });
        expect(call('npm', [...view, '--json'])).toEqual({ status: 0, out: '"1.0.0"\n' });
        expect(call('npm', view)).toEqual({ status: 0, out: '1.0.0\n' });
        expect(call('npm', ['view', `${PACKAGE}@1.0.1`, 'version', '--json', '--prefer-online'])).toMatchObject({
            status: 1,
            out: expect.stringContaining('"E404"'),
        });
        // Another package is one npm does not know; a read from npm's cache, a field no run reads,
        // and a list without --json are refused.
        expect(call('npm', ['view', 'langsys-js-vue', 'versions', '--json', '--prefer-online'])).toMatchObject({
            status: 1,
            out: expect.stringContaining('"E404"'),
        });
        expect(call('npm', ['view', 'langsys-js-vue@1.0.0', 'version', '--prefer-online']).status).toBe(1);
        expect(call('npm', ['view', PACKAGE, 'versions', '--json']).status).toBe(2);
        expect(call('npm', view.slice(0, 3)).status).toBe(2);
        expect(call('npm', ['view', PACKAGE, 'versions', '--prefer-online']).status).toBe(2);
        expect(call('npm', ['view', PACKAGE, 'dist-tags', '--json', '--prefer-online']).status).toBe(2);
        for (const args of [
            ['publish'],
            ['publish', '--provenance', '--tag', 'next'],
            ['pkg', 'set', 'name=other'],
            ['pkg', 'set', 'version='],
            ['install'],
            ['dist-tag', 'add', `${PACKAGE}@1.0.0`, 'latest'],
        ]) {
            expect(call('npm', args).status, args.join(' ')).toBe(2);
        }
        expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version).toBe('0.0.0');
        expect(existsSync(join(dir, 'published'))).toBe(false);
        expect(call('npm', ['publish', '--provenance']).status).toBe(0);
        expect(readFileSync(join(dir, 'published'), 'utf8')).toBe('0.0.0\n');
    });

    it("gh answers this repository's releases with a token, makes one only for a tag on origin, and refuses every other call", () => {
        commit('Next');
        git('tag', 'v1.0.1');
        const notes = join(dir, 'notes.md');
        writeFileSync(notes, '- Next\n');
        const create = ['release', 'create', 'v1.0.1', '--verify-tag', '--target', head(), '--title', 'v1.0.1'];
        const made = [...create, '--notes-file', notes, '--latest=true'];
        for (const args of [
            create.concat('--notes', '- Next', '--latest=true'),
            create.concat('--notes-file', notes),
            made.filter((a) => a !== '--verify-tag'),
            made.map((a) => (a === head() ? 'main' : a)),
            made.concat('--prerelease'),
            ['release', 'view', 'v1.0.1'],
            ['release', 'delete', 'v1.0.1'],
            ['api', '-X', 'POST', `repos/${REPO}/releases`],
        ]) {
            expect(call('gh', args).status, args.join(' ')).toBe(2);
        }
        expect(call('gh', made, { GH_TOKEN: undefined }).status).toBe(4);
        // --verify-tag: the tag must be on origin.
        expect(call('gh', made).status).toBe(1);
        git('push', '-q', 'origin', 'v1.0.1');
        expect(call('gh', made).status).toBe(0);
        expect(call('gh', ['release', 'view', 'v1.0.1', '--json', 'tagName']).status).toBe(0);
        expect(call('gh', ['api', `repos/${REPO}/releases/tags/v1.0.1`])).toMatchObject({
            status: 0,
            out: expect.stringContaining('"tag_name": "v1.0.1"'),
        });
        expect(call('gh', ['api', `repos/${REPO}/releases/tags/v1.0.1`], { GH_TOKEN: undefined }).status).toBe(4);
        expect(call('gh', ['api', 'repos/langsys/langsys-js-vue/releases/tags/v1.0.1']).status).toBe(1);
        expect(call('gh', ['api', `repos/${REPO}/releases`]).status).toBe(1);
    });
});

describe("publish.yml's release run", () => {
    let before: string;
    beforeEach(() => {
        adopt();
        git('tag', 'v1.0.0');
        git('push', '-q', 'origin', 'main', 'v1.0.0');
        before = head();
    });

    it('works out the version, publishes, tags, makes the release, then announces it with the summary', () => {
        commit('Feature (#7)\n\nWhat it does.\n\n[bump:minor] [deploy_summary]');
        const run = releaseRun(before);
        expect(run.failed, run.log).toBe(false);
        expect(run.log).not.toContain('::warning::');
        expect(readFileSync(join(dir, 'published'), 'utf8')).toBe('1.1.0\n');
        // npm brought up to one that publishes through OIDC (the runner's Node ships an older one),
        // and the dependencies the build needs installed, before the publish.
        const calls = readFileSync(join(dir, 'npm.log'), 'utf8')
            .split('\n')
            .filter((c) => c && !c.startsWith('view '));
        expect(calls).toEqual(['install -g npm@latest', 'ci', 'pkg set version=1.1.0', 'publish --provenance']);
        expect(git('ls-remote', '--tags', 'origin')).toContain('refs/tags/v1.1.0');
        expect(posts(dir)).toEqual([
            {
                channel_id: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
                message: announcement('1.1.0', 'What it does.'),
            },
        ]);
        expect(run.log + readFileSync(join(dir, 'gh.log'), 'utf8')).not.toMatch(NOT_TO_PRINT);
    });

    it("releases a merge as its pull request's description reads, whatever the wrap left alone on a line", () => {
        const description = wrappedDescription('[bump:none]');
        mergePull(21, description);
        const run = releaseRun(before);
        expect(run.failed, run.log).toBe(false);
        expect(readFileSync(join(dir, 'published'), 'utf8')).toBe('1.0.1\n');
        expect(readFileSync(join(dir, 'notes-v1.0.1'), 'utf8')).toBe(notesOf(description));
        expect(posts(dir).map((p) => p.message)).toEqual([announcement('1.0.1', notesOf(description).trimEnd())]);
    });

    it('publishes and posts nothing for [bump:none], and finishes green', () => {
        commit('Hold\n\n[bump:none]');
        const run = releaseRun(before);
        expect(run.failed, run.log).toBe(false);
        expect(existsSync(join(dir, 'published'))).toBe(false);
        expect(existsSync(join(dir, 'releases'))).toBe(false);
        expect(posts(dir)).toEqual([]);
    });

    it('releases but posts nothing with [skip notification] on HEAD', () => {
        commit('Quiet\n\n[skip notification]');
        const run = releaseRun(before);
        expect(run.failed, run.log).toBe(false);
        expect(readFileSync(join(dir, 'published'), 'utf8')).toBe('1.0.1\n');
        expect(posts(dir)).toEqual([]);
    });

    it('on a re-run, publishes nothing a second time, makes no second release and posts once more', () => {
        commit('Fix');
        expect(releaseRun(before).failed).toBe(false);
        const again = releaseRun(before);
        expect(again.failed, again.log).toBe(false);
        expect(readFileSync(join(dir, 'published'), 'utf8')).toBe('1.0.1\n');
        expect(readFileSync(join(dir, 'releases'), 'utf8')).toBe('v1.0.1\n');
        expect(posts(dir)).toHaveLength(2);
        expect(posts(dir)[1]).toEqual(posts(dir)[0]);
    });

    it('on a re-run of a merge carrying [skip notification], posts nothing again', () => {
        commit('Quiet\n\n[skip notification]');
        expect(releaseRun(before).failed).toBe(false);
        const again = releaseRun(before);
        expect(again.failed, again.log).toBe(false);
        expect(again.outputs.plan.version).toBe('1.0.1');
        expect(posts(dir)).toEqual([]);
    });

    it('stops at a failed publish: no tag, no release, no announcement', () => {
        commit('Fix');
        const run = releaseRun(before, { FAKE_NPM_PUBLISH_FAIL: '1' });
        expect(run.failed).toBe(true);
        expect(run.outputs.plan.version).toBe('1.0.1');
        expect(git('tag', '--list', 'v1.0.1')).toBe('');
        expect(existsSync(join(dir, 'releases'))).toBe(false);
        expect(posts(dir)).toEqual([]);
    });

    it('keeps the release when the announcement fails', () => {
        commit('Fix');
        const run = releaseRun(before, { FAKE_MM_STATUS: '500' });
        expect(run.failed, run.log).toBe(false);
        expect(run.log).toMatch(
            /^::warning::The release was not announced in Langsys Logs: Mattermost answered HTTP 500$/m
        );
        expect(readFileSync(join(dir, 'releases'), 'utf8')).toBe('v1.0.1\n');
    });
});

describe("publish.yml's notice of a failed release", () => {
    let before: string;
    beforeEach(() => {
        adopt();
        git('tag', 'v1.0.0');
        before = head();
    });

    const notice = (ci: string, release: string, version = '', env: Record<string, string | undefined> = {}) =>
        runJob(JOBS['failure-notice'].steps, needsValues(ci, release, version), {
            GITHUB_EVENT_PATH: pushEvent(before),
            ...env,
        });

    it('posts one notice with the run and the job, when the tests fail, with [skip notification] on HEAD too', () => {
        commit('Fix\n\n[skip notification]');
        const run = notice('failure', 'skipped');
        expect(run.failed, run.log).toBe(false);
        expect(posts(dir)).toEqual([
            {
                channel_id: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
                message: failureNotice('', 'Tests', RUN_ID),
            },
        ]);
    });

    it('names the version once the run had one, when the release job fails, with [skip notification] on HEAD too', () => {
        commit('Fix\n\n[skip notification]');
        const failed = releaseRun(before, { FAKE_NPM_PUBLISH_FAIL: '1' });
        expect(failed.failed).toBe(true);
        const run = notice('success', 'failure', failed.outputs.plan.version);
        expect(run.failed, run.log).toBe(false);
        expect(posts(dir)).toEqual([
            {
                channel_id: SECRETS.MATTERMOST_BOT_CHANNEL_ID,
                message: failureNotice('1.0.1', 'Release', RUN_ID),
            },
        ]);
    });

    it('posts nothing for a merge carrying [bump:none]', () => {
        commit('Hold\n\n[bump:none]');
        const run = notice('failure', 'skipped');
        expect(run.failed, run.log).toBe(false);
        expect(run.log).toContain('releases nothing');
        expect(posts(dir)).toEqual([]);
        // [version:X.Y.Z] beside it releases, so its failure is announced.
        commit('Both\n\n[bump:none] [version:2.0.0]');
        notice('failure', 'skipped');
        expect(posts(dir)).toHaveLength(1);
        // So is a HEAD that carries its version tag: it is released whatever its markers say.
        commit('Tagged\n\n[bump:none]');
        git('tag', 'v1.0.1');
        notice('success', 'failure', '1.0.1');
        expect(posts(dir)).toHaveLength(2);
        expect(posts(dir)[1].message).toBe(failureNotice('1.0.1', 'Release', RUN_ID));
    });

    it("reads HEAD's [bump:none] through its pull request, and posts when GitHub cannot say", () => {
        // The wrap leaves [bump:none] from a sentence alone on a line of the merge commit.
        mergePull(20, wrappedDescription('[bump:none]'));
        let run = notice('failure', 'skipped');
        expect(run.failed, run.log).toBe(false);
        expect(posts(dir)).toHaveLength(1);
        // A merge that does carry [bump:none], whose pull request GitHub cannot be asked about.
        commit('Hold\n\n[bump:none]');
        run = notice('failure', 'skipped', '', { FAKE_GH_PULLS_DOWN: '1' });
        expect(run.failed, run.log).toBe(false);
        expect(posts(dir)).toHaveLength(2);
        // A description edited after the merge is read as it stands, as the release reads it.
        mergePull(23, 'Notes.\n\n[deploy_summary]', 'Notes.\n\n[bump:none]');
        run = notice('failure', 'skipped');
        expect(run.failed, run.log).toBe(false);
        expect(run.log).toContain('releases nothing');
        expect(posts(dir)).toHaveLength(2);
        mergePull(24, 'Hold.\n\n[bump:none]', 'Released after all.\n\n[deploy_summary]');
        run = notice('failure', 'skipped');
        expect(run.failed, run.log).toBe(false);
        expect(posts(dir)).toHaveLength(3);
    });

    it('never fails, and names no host or secret, when the post fails', () => {
        commit('Fix');
        for (const env of [{ FAKE_MM_STATUS: '500' }, { FAKE_CURL_EXIT: '7' }]) {
            const run = notice('failure', 'skipped', '', env);
            expect(run.failed, run.log).toBe(false);
            expect(run.log).toMatch(/^::warning::The failed release was not announced in Langsys Logs: /m);
            expect(run.log).not.toMatch(NOT_TO_PRINT);
        }
        expect(posts(dir)).toEqual([]);
    });
});

describe('publish.yml', () => {
    const steps: Step[] = JOBS.release.steps;
    const indexOf = (pattern: RegExp) => steps.findIndex((s) => pattern.test(s.run ?? ''));
    const ALL = readdirSync(join(ROOT, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f));

    it('runs on every push to main, and on pull requests as a dry run; no manual run releases', () => {
        expect(PUBLISH_YML.on).toEqual({
            push: { branches: ['main'] },
            pull_request: { branches: ['main'], types: ['opened', 'synchronize', 'reopened', 'edited'] },
        });
        expect(JOBS['dry-run'].if).toBe("github.event_name == 'pull_request'");
        expect(lastStep(JOBS['dry-run'])).toMatchObject({ env: { DRY_RUN: '1' }, run: 'node _dev_/release-plan.mjs' });
        for (const id of ['ci', 'release']) expect(JOBS[id].if, id).toBe("github.event_name == 'push'");
        expect(JOBS['failure-notice'].if).toBe("failure() && github.event_name == 'push'");
    });

    it('runs the tests first, as the CI workflow it calls, which does not run on a push to main itself', () => {
        expect(JOBS.ci.uses).toBe('./.github/workflows/ci.yml');
        expect(JOBS.release.needs).toBe('ci');
        const ci = workflow('ci.yml');
        expect(ci.on).toEqual({ push: { 'branches-ignore': ['main'] }, pull_request: null, workflow_call: null });
        expect(ci.jobs.check.steps.map((s: Step) => s.run).filter(Boolean)).toEqual([
            'npm ci',
            'npm run typecheck',
            'npm test -- --run',
        ]);
    });

    it('asks nothing of the CI workflow it calls beyond what its ci job grants, so GitHub starts the run', () => {
        // A called workflow holds no more than its caller grants; a job asking for more makes
        // GitHub refuse the whole run at startup, which releases nothing and posts no notice.
        const granted = JOBS.ci.permissions ?? PUBLISH_YML.permissions;
        expect(granted).toEqual({ contents: 'read' });
        const ci = workflow('ci.yml');
        expect(ci.permissions).toBeUndefined();
        for (const [name, job] of Object.entries<{ permissions?: Record<string, string> }>(ci.jobs)) {
            for (const [scope, level] of Object.entries(job.permissions ?? {})) {
                expect(`${name}: ${scope}: ${granted[scope] ?? 'none'}`).toBe(
                    `${name}: ${scope}: ${level === 'read' && granted[scope] === 'write' ? 'write' : level}`
                );
            }
        }
    });

    it('checks out every job that reads tags with the whole history', () => {
        for (const id of ['dry-run', 'release', 'failure-notice']) {
            const checkout = (JOBS[id].steps as Step[]).find((s) => s.uses?.startsWith('actions/checkout@'));
            expect(checkout?.with, id).toEqual({ 'fetch-depth': 0 });
        }
    });

    it('queues every push run whole, its tests included, in one group that never cancels; pull requests stay out', () => {
        // One name for push runs, so merges release in the order they reached main; a pull
        // request's run is in a group of its own, its run's id.
        expect(PUBLISH_YML.concurrency).toEqual({
            group: "${{ github.event_name == 'push' && 'release' || github.run_id }}",
            queue: 'max',
        });
        for (const id of Object.keys(JOBS)) expect(JOBS[id].concurrency, id).toBeUndefined();
        expect(workflow('ci.yml').concurrency).toBeUndefined();
    });

    it('gives each job that looks up a pull request pull-requests: read and a token, and each that posts actions: read', () => {
        // A job's permissions replace the workflow's, so each restates what its checkout needs.
        expect(JOBS['dry-run'].permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
        expect(JOBS.release.permissions).toEqual({
            contents: 'write',
            'id-token': 'write',
            'pull-requests': 'read',
            actions: 'read',
        });
        expect(JOBS['failure-notice'].permissions).toEqual({
            contents: 'read',
            'pull-requests': 'read',
            actions: 'read',
        });
        const plan = steps.find((s) => s.id === 'plan')!;
        for (const step of [lastStep(JOBS['dry-run']), plan, lastStep(JOBS['failure-notice'])])
            expect(step.env?.GH_TOKEN, step.name).toBe('${{ github.token }}');
    });

    it('publishes through the npm-publish environment, as npm trusted publishing names it, from the release job alone', () => {
        expect(JOBS.release.environment).toBe('npm-publish');
        expect(JOBS.release.permissions).toMatchObject({ contents: 'write', 'id-token': 'write' });
        expect(PUBLISH_YML.permissions).toEqual({ contents: 'read' });
        expect(JOBS.release['timeout-minutes']).toBeUndefined();
        for (const file of ALL) {
            const wf = workflow(file);
            expect(wf.on?.release, file).toBeUndefined();
            expect(wf.on?.push?.tags, file).toBeUndefined();
            if (file !== 'publish.yml')
                expect(readFileSync(join(ROOT, '.github/workflows', file), 'utf8'), file).not.toMatch(
                    /npm publish|release-publish/
                );
        }
    });

    it('plans, then publishes, tags and releases, then announces, each only once the steps before it succeeded', () => {
        const plan = steps.findIndex((s) => s.id === 'plan');
        const publish = indexOf(/^_dev_\/release-publish\.sh$/);
        const announce = indexOf(/^_dev_\/announce-release\.sh "\$RELEASE_TAG"$/);
        expect(plan).toBeGreaterThan(0);
        expect(steps[plan].run).toBe('node _dev_/release-plan.mjs');
        expect(publish).toBeGreaterThan(plan);
        expect(announce).toBeGreaterThan(publish);
        expect(steps[publish].if).toBe("steps.plan.outputs.release == 'true'");
        // The publish step takes the plan's version, its latest flag and its notes file.
        expect(steps[publish].env).toEqual({
            RELEASE_VERSION: '${{ steps.plan.outputs.version }}',
            RELEASE_LATEST: '${{ steps.plan.outputs.latest }}',
            RELEASE_SUMMARY_FILE: '${{ runner.temp }}/release-summary.md',
            GH_TOKEN: '${{ github.token }}',
        });
        expect(steps[plan].env).toEqual({
            RELEASE_SUMMARY_FILE: '${{ runner.temp }}/release-summary.md',
            GH_TOKEN: '${{ github.token }}',
        });
        expect(steps[announce].if).toBe(
            "success() && steps.plan.outputs.release == 'true' && steps.plan.outputs.notify == 'true'"
        );
        // Inside the script: the publish, then the tag, then the release, the notes from a file.
        const script = readFileSync(join(ROOT, '_dev_/release-publish.sh'), 'utf8');
        const at = (s: string) => script.indexOf(s);
        expect(at('npm publish --provenance')).toBeGreaterThan(at('npm pkg set "version=$version"'));
        expect(at('git push origin "refs/tags/$tag"')).toBeGreaterThan(at('npm publish --provenance'));
        expect(at('gh release create "$tag"')).toBeGreaterThan(at('git push origin "refs/tags/$tag"'));
        expect(script).toContain('--notes-file "$notes"');
    });

    it('carries no commit message, description or notes in an expression, an env or an output', () => {
        for (const file of ALL) {
            const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8');
            for (const banned of [
                'github.event.head_commit',
                'github.event.commits',
                'github.event.pull_request.body',
                'github.event.pull_request.title',
                'github.event.release.body',
            ]) {
                expect(text, `${file}: ${banned}`).not.toContain(banned);
            }
        }
        expect(JOBS.release.outputs).toEqual({ version: '${{ steps.plan.outputs.version }}' });
        for (const s of steps) expect(s.run ?? '', s.name).not.toContain('${{');
    });

    it('announces, and posts a failure notice, without ever failing the run, through a step limit and the secrets it names', () => {
        const announce = steps[indexOf(/announce-release\.sh "\$RELEASE_TAG"/)];
        const failure = lastStep(JOBS['failure-notice']);
        expect(failure.run).toBe('_dev_/announce-release.sh --failed');
        for (const step of [announce, failure]) {
            expect(step['continue-on-error'], step.name).toBe(true);
            for (const name of Object.keys(SECRETS))
                expect(step.env?.[name], `${step.name}: ${name}`).toBe(`\${{ secrets.${name} }}`);
        }
        expect(announce['timeout-minutes']).toBe(10);
        expect(failure['timeout-minutes']).toBeLessThanOrEqual(5);
        expect(JOBS['failure-notice'].needs).toEqual(['ci', 'release']);
    });
});
