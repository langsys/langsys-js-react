#!/usr/bin/env node
//
// Works out what a push to main releases (SDK spec REL-2): the version, the summary that
// becomes the GitHub release's notes and the Langsys Logs post's, and whether the release is
// announced. publish.yml runs it on every push to main once the tests pass, and on every pull
// request as a dry run, which prints what the merge would release and publishes nothing.
//
//   node _dev_/release-plan.mjs              plan HEAD's release
//   node _dev_/release-plan.mjs --withheld   exit 0 when HEAD's own markers release nothing,
//                                            1 when they release (the failure notice's test)
//
//   DRY_RUN               non-empty: a pull request's dry run. HEAD is the merge GitHub tests
//                         the pull request as, and the pull request's title and description,
//                         read from the event file ($GITHUB_EVENT_PATH), stand for its message,
//                         as the repository's merge settings write a merge's message.
//   GITHUB_OUTPUT         where the outputs go: release (true or false), version, tag,
//                         notify (true or false) and latest (true when no higher version tag
//                         exists)
//   RELEASE_SUMMARY_FILE  where the summary goes ($RUNNER_TEMP/release-summary.md by default)
//
// The markers are the Langsys API's (deploy-server.sh) and count only on a directive line, a
// line of nothing but [...] markers and whitespace, so a marker named in a sentence is never
// read. HEAD's directive lines decide; only when they hold no version marker do those of every
// commit since the last version tag, with [bump:none] taken out, since only HEAD withholds a
// release. [version:X.Y.Z] releases that version, [bump:none] nothing, then [bump:major],
// [bump:minor], [bump:patch]; with none, a patch. Any other [version:...] or [bump:...] on a
// line read for the version, in any letter case or with spaces inside its brackets, fails the run, as does a version not above the last version tag
// and every version npm lists.
//
// The last version is the highest vX.Y.Z tag in the repository. A HEAD that carries a version
// tag is released as that version, unchecked, so its run can be re-run. When the last
// version's tag is not reachable from HEAD, a later merge was released first: if that tag's
// commit descends from HEAD, the release holds HEAD's changes and nothing is released;
// otherwise the run fails. Until the last version was released on a merge, every push's version
// is chosen, never computed: HEAD carries [version:X.Y.Z] or [bump:none], since main can hold
// changes since that tag that a computed version would misname. A version was released on a
// merge when its tagged commit holds this script, which only release on merge has; with no
// version tag, none was.
//
// The summary is HEAD's body without its directive lines when a directive line of HEAD holds
// [deploy_summary]; otherwise, or when that leaves nothing, the subjects of the commits since
// the last version tag, newest first, as a list of at most 15, leaving out merge commits,
// subjects starting "Release v", "[bump:" or "[version:", and commits with [skip changelog] on
// a directive line. The release is announced unless a directive line of HEAD holds
// [skip notification] and none holds [notify].
//
// Messages and the summary reach no command as an argument or an environment variable: git
// writes them to this process, and the summary goes to a file. Any failure is an ::error::
// and exit 1, before anything is published.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The file only release on merge has: a version whose tagged commit holds it was released on a merge. */
const PLAN_SCRIPT = '_dev_/release-plan.mjs';
const SUBJECTS = 15;

const DIRECTIVE = /^[ \t\v\f]*(?:\[[^\]\n]+\][ \t\v\f]*)+$/;
const MARKER = /\[([^\]\n]+)\]/g;
const PLAIN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const BUMPS = ['major', 'minor', 'patch'];

class PlanError extends Error {}
const fail = (message) => {
    throw new PlanError(message);
};

function git(...args) {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Whether commit `a` is an ancestor of commit `b` (or the same commit). */
function isAncestor(a, b) {
    const r = spawnSync('git', ['merge-base', '--is-ancestor', a, b], { stdio: 'ignore' });
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    return fail(`git could not compare ${a} with ${b}`);
}

const noCR = (text) => text.split('\r').join('');

/** The directive lines of a message. */
const directiveLines = (message) =>
    noCR(message)
        .split('\n')
        .filter((line) => DIRECTIVE.test(line));

/** The markers on the directive lines of a message, without their brackets. */
const markersOf = (message) => directiveLines(message).flatMap((line) => [...line.matchAll(MARKER)].map((m) => m[1]));

/** [major, minor, patch, pre-release] of a version npm lists, or null. */
function parseVersion(text) {
    const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''] : null;
}

/** Whether plain version `a` is above version `b`: a pre-release is below its plain version. */
function above(a, b) {
    const x = parseVersion(a);
    const y = parseVersion(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return y[3] !== '' && x[3] === '';
}

function bump(version, kind) {
    const [major, minor, patch] = parseVersion(version);
    if (kind === 'major') return `${major + 1}.0.0`;
    if (kind === 'minor') return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
}

/** The highest version tag among `tags`, or ''. */
function highest(tags) {
    let best = '';
    for (const tag of tags) {
        if (VERSION_TAG.test(tag) && (!best || above(tag.slice(1), best.slice(1)))) best = tag;
    }
    return best;
}

const lines = (text) => text.split('\n').filter(Boolean);

/**
 * The version a set of markers asks for: { version } for [version:X.Y.Z], { none } for
 * [bump:none], { bump } for the highest bump, or null for none. A malformed version marker,
 * or two versions, fail.
 */
function decide(markers, where) {
    const versions = new Set();
    const bumps = new Set();
    for (const marker of markers) {
        const loose = marker.replace(/[ \t\v\f]/g, '').toLowerCase();
        if ((loose.startsWith('version:') || loose.startsWith('bump:')) && loose !== marker) {
            fail(
                `[${marker}] ${where} is not a version marker: one is written in lower case with no spaces inside its brackets, as [bump:minor] or [version:X.Y.Z]. Nothing is released.`
            );
        }
        if (marker.startsWith('version:')) {
            const version = marker.slice('version:'.length);
            if (!PLAIN.test(version)) {
                fail(
                    `[${marker}] ${where} is not a version marker: a version is X.Y.Z, digits only, with no pre-release part. Nothing is released.`
                );
            }
            versions.add(version);
        } else if (marker.startsWith('bump:')) {
            const kind = marker.slice('bump:'.length);
            if (kind !== 'none' && !BUMPS.includes(kind)) {
                fail(
                    `[${marker}] ${where} is not a version marker: a bump is major, minor, patch or none. Nothing is released.`
                );
            }
            bumps.add(kind);
        }
    }
    if (versions.size > 1)
        fail(`${where} names more than one version (${[...versions].join(', ')}). Nothing is released.`);
    if (versions.size === 1) return { version: [...versions][0] };
    if (bumps.has('none')) return { none: true };
    const kind = BUMPS.find((k) => bumps.has(k));
    return kind ? { bump: kind } : null;
}

/** The event that started the run, or null off a runner. */
function event() {
    const path = process.env.GITHUB_EVENT_PATH;
    if (!path) return null;
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return fail('The event file could not be read.');
    }
}

/**
 * HEAD's message and body: the commit's, or in a dry run the pull request's title and
 * description, as the repository's merge settings write them into the merge.
 */
function headOf(dry) {
    if (!dry) {
        return {
            message: noCR(git('log', '-1', '--format=%B', 'HEAD')),
            body: noCR(git('log', '-1', '--format=%b', 'HEAD')),
        };
    }
    const pr = event()?.pull_request;
    if (!pr) fail('A dry run reads the pull request from the event file, and there is none.');
    const title = typeof pr.title === 'string' ? pr.title : '';
    const body = typeof pr.body === 'string' ? pr.body : '';
    return { message: noCR(`${title}\n\n${body}`), body: noCR(body) };
}

/** Whether the version `tag` names was released on a merge: its commit holds this script. */
function releasedOnMerge(tag) {
    if (!tag) return false;
    return spawnSync('git', ['cat-file', '-e', `${tag}^{commit}:${PLAN_SCRIPT}`], { stdio: 'ignore' }).status === 0;
}

/** The versions npm lists for the package. */
function registryVersions(name) {
    const r = spawnSync(
        'npm',
        ['view', name, 'versions', '--json', '--prefer-online', '--fetch-timeout=20000', '--fetch-retries=0'],
        {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 60_000,
            maxBuffer: 1 << 26,
        }
    );
    let answer;
    try {
        answer = JSON.parse(r.stdout);
    } catch {
        answer = undefined;
    }
    if (r.status === 0 && answer !== undefined) return [answer].flat().filter((v) => typeof v === 'string');
    if (answer?.error?.code === 'E404') return [];
    return fail(
        `npm's list of ${name} versions could not be read, so the version cannot be checked against it. Nothing is released.`
    );
}

/** The summary: HEAD's description with [deploy_summary], else the subjects since `since`. */
function summarize(headDirectiveMarkers, body, since) {
    if (headDirectiveMarkers.includes('deploy_summary')) {
        const kept = body.split('\n').filter((line) => !DIRECTIVE.test(line));
        while (kept.length && !kept[0].trim()) kept.shift();
        while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
        const text = kept.join('\n');
        if (text.trim()) return text;
    }
    const range = since ? `${since}..HEAD` : 'HEAD';
    const subjects = [];
    for (const record of git('log', '--no-merges', '-z', '--format=%s%x1f%B', range).split('\0')) {
        if (subjects.length === SUBJECTS) break;
        if (!record) continue;
        const cut = record.indexOf('\x1f');
        const subject = noCR(record.slice(0, cut));
        if (/^(Release v|\[bump:|\[version:)/.test(subject)) continue;
        if (markersOf(record.slice(cut + 1)).includes('skip changelog')) continue;
        subjects.push(`- ${subject}`);
    }
    return subjects.join('\n');
}

function plan(dry) {
    const head = git('rev-parse', '--verify', '-q', 'HEAD^{commit}').trim();
    const { message, body } = headOf(dry);
    const headMarkers = markersOf(message);

    const headTag = highest(lines(git('tag', '--points-at', 'HEAD')));
    const notify = !(headMarkers.includes('skip notification') && !headMarkers.includes('notify'));

    if (headTag) {
        // A re-run: HEAD was released as this version, whatever version its markers name;
        // [skip notification] on HEAD still holds the post.
        const own = new Set(lines(git('tag', '--points-at', 'HEAD')));
        const since = highest(lines(git('tag', '--merged', 'HEAD')).filter((t) => !own.has(t)));
        const version = headTag.slice(1);
        return {
            release: true,
            version,
            notify,
            latest: highest(lines(git('tag', '--list', 'v*'))) === headTag,
            how: `HEAD already carries ${headTag}, so its run releases that version again, publishing only what is missing`,
            summary: summarize(headMarkers, body, since),
        };
    }

    const lastTag = highest(lines(git('tag', '--list', 'v*')));
    if (lastTag && !isAncestor(lastTag, head)) {
        if (isAncestor(head, lastTag)) {
            return { release: false, how: `${lastTag}, released from a later commit, already holds this one` };
        }
        fail(
            `The last version, ${lastTag}, is on a commit HEAD neither reaches nor precedes, so a version computed here could hold code older than it. Nothing is released.`
        );
    }
    const last = lastTag ? lastTag.slice(1) : '';

    let decision = decide(headMarkers, "on HEAD's directive lines");
    const headDecision = decision;
    let from = 'its own marker';
    if (!decision) {
        const range = lastTag ? `${lastTag}..HEAD` : 'HEAD';
        const earlier = git('log', '-z', '--format=%B', range)
            .split('\0')
            .flatMap(markersOf)
            .filter((m) => m !== 'bump:none');
        decision = decide(earlier, `on a directive line of a commit since ${lastTag || 'the first commit'}`);
        from = 'a marker on a commit it brings';
    }

    if (!releasedOnMerge(lastTag) && !(headDecision && (headDecision.none || headDecision.version))) {
        fail(
            lastTag
                ? `The last version, ${lastTag}, was not released on a merge, so until a version is, HEAD carries the version the next release must have ([version:X.Y.Z]) or [bump:none] on a directive line: main can hold changes since ${lastTag} that a computed version would misname. Nothing is released.`
                : 'No version tag exists, so the first version is chosen, never computed: HEAD carries [version:X.Y.Z], or [bump:none] to release nothing, on a directive line. Nothing is released.'
        );
    }

    if (decision?.none) return { release: false, how: '[bump:none]: the merge goes to main unreleased' };

    let version;
    let how;
    if (decision?.version) {
        version = decision.version;
        how = `[version:${version}], from ${from}`;
        if (last && !above(version, last))
            fail(`[version:${version}] is not above the last version, ${last}. Nothing is released.`);
    } else {
        const kind = decision?.bump ?? 'patch';
        version = bump(last, kind);
        how = decision ? `a ${kind} bump of ${last}, from ${from}` : `a patch of ${last}, with no marker`;
    }

    const name = JSON.parse(readFileSync('package.json', 'utf8')).name;
    const listed = registryVersions(name).filter((v) => parseVersion(v) && !above(version, v));
    if (listed.length)
        fail(`${version} is not above ${listed.join(', ')}, which npm already lists for ${name}. Nothing is released.`);

    return { release: true, version, notify, latest: true, how, summary: summarize(headMarkers, body, lastTag) };
}

/** Whether HEAD's own markers release nothing: [bump:none] and no [version:X.Y.Z], on an untagged HEAD. */
function withheld() {
    if (highest(lines(git('tag', '--points-at', 'HEAD')))) return false;
    const markers = markersOf(git('log', '-1', '--format=%B', 'HEAD'));
    return markers.includes('bump:none') && !markers.some((m) => m.startsWith('version:') && PLAIN.test(m.slice(8)));
}

function output(values) {
    if (!process.env.GITHUB_OUTPUT) return;
    appendFileSync(
        process.env.GITHUB_OUTPUT,
        Object.entries(values)
            .map(([k, v]) => `${k}=${v}\n`)
            .join('')
    );
}

function main() {
    if (process.argv[2] === '--withheld') {
        const yes = withheld();
        console.log(
            yes ? "HEAD's own markers release nothing ([bump:none])." : "HEAD's own markers do not withhold a release."
        );
        return yes ? 0 : 1;
    }
    const dry = Boolean(process.env.DRY_RUN);
    const result = plan(dry);
    const lead = dry ? 'Dry run: this merge releases' : 'Releasing';
    if (!result.release) {
        output({ release: 'false' });
        console.log(
            dry ? `Dry run: this merge releases nothing (${result.how}).` : `Nothing is released (${result.how}).`
        );
        return 0;
    }
    const file =
        process.env.RELEASE_SUMMARY_FILE ||
        join(process.env.RUNNER_TEMP || process.env.TMPDIR || '/tmp', 'release-summary.md');
    writeFileSync(file, result.summary ? `${result.summary}\n` : '');
    output({
        release: 'true',
        version: result.version,
        tag: `v${result.version}`,
        notify: String(result.notify),
        latest: String(result.latest),
    });
    console.log(`${lead} ${result.version} (${result.how}).`);
    console.log(
        result.notify
            ? 'It is announced in Langsys Logs.'
            : 'It is not announced in Langsys Logs: HEAD carries [skip notification] without [notify].'
    );
    // The summary prints as it is; on a runner a line of it starting with "::" would run as a
    // workflow command, so commands stay off while it prints.
    const token = process.env.GITHUB_ACTIONS ? `release-plan-${randomBytes(12).toString('hex')}` : '';
    if (token) console.log(`::stop-commands::${token}`);
    console.log(
        result.summary
            ? `Summary:\n${result.summary}`
            : 'Summary: none (no commit since the last version has a subject to list).'
    );
    if (token) console.log(`::${token}::`);
    return 0;
}

try {
    process.exitCode = main();
} catch (error) {
    if (!(error instanceof PlanError)) throw error;
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
}
