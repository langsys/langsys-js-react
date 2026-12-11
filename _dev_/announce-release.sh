#!/usr/bin/env bash
#
# Announces a release of this package in the Langsys Logs channel in Mattermost, as the
# langsys bot (SDK spec REL-1), or that a release run failed.
#
#   _dev_/announce-release.sh <tag>      the release of <tag>, once npm lists its version
#   _dev_/announce-release.sh            a dry run only: the latest release
#   _dev_/announce-release.sh --failed   the release run failed
#
# The release is read back from GitHub (`gh api repos/<owner>/<repo>/releases/tags/<tag>`, with
# GH_TOKEN) into a file, as {"release": …}, and only release.tag_name and release.body are read
# from it. A dry run reads a tag with no release as a release with empty notes.
#
#   MATTERMOST_BASE_URL        the Mattermost API root, ending in /api/v4
#   MATTERMOST_BOT_TOKEN       the langsys bot's token
#   MATTERMOST_BOT_CHANNEL_ID  the Langsys Logs channel
#   DRY_RUN=1                  print the payload instead of posting it. A dry run needs only
#                              to know whether each secret is set: a value of "false" (what
#                              `${{ secrets.X != '' }}` gives) or none means it is missing.
#   FAILED_JOB                 with --failed: the job that failed
#   RELEASE_VERSION            with --failed: the version, once the run has one
#
# The three are repository secrets of the same names. The message is laid out as the Langsys
# API's deploy notice is: "##### <package> - :rocket: Release v<version> successful", then the
# facts as lines of a code-formatted label and its value (`Version`, `Duration`, `Registry`
# linking the version on npm, `Release notes` linking the release), then, after a blank line,
# "**Changes:**" and the release notes cut at 3,000 code points; empty notes leave out the
# blank line and "**Changes:**". It is posted once npm lists the version, or when the
# five-minute window for that ends, with a warning. The failure notice is
# "##### <package> - :rotating_light: Release v<version> failed" ("Release failed" and no
# `Version` line before the run has its version), then `Version`, `Failed at` (the job that
# failed), `Run` (linking the run) and `Duration`. It goes out whatever HEAD's markers say,
# except for a merge whose own markers release nothing ([bump:none]), as
# `_dev_/release-plan.mjs --withheld` decides. The duration is the whole seconds from the run's
# start (run_started_at, read with GH_TOKEN; the job holds actions: read) to the post; with no
# run (GITHUB_RUN_ID), or a start that cannot be read, the `Duration` line is left out.
#
# A real run never exits non-zero: the release run runs it after the version is on npm, or
# after the run failed, so a post that fails is a warning, never a failed release. A dry run
# fails when it cannot build the payload, so CI catches a script that no longer builds one.
# The notes reach no command as an argument or an environment variable (Linux caps each at
# 128 KiB, and notes can reach 125,000 characters): jq reads them from the file gh writes. No
# secret is printed, and the token reaches curl as a header file, never as an argument.
#
# RELEASE_POST_WINDOW and RELEASE_POST_READ_LIMIT (seconds; 300 and 30) shorten the wait
# for npm in tests.

set -euo pipefail

dry_run="${DRY_RUN:-}"
root="$(cd "$(dirname "$0")/.." && pwd)"
window="${RELEASE_POST_WINDOW:-300}"
read_limit="${RELEASE_POST_READ_LIMIT:-30}"

failed=""
if [ "${1:-}" = --failed ]; then
    failed=1
    shift
fi
what="The release was"
[ -z "$failed" ] || what="The failed release was"

fail() {
    if [ -n "$dry_run" ]; then
        echo "announce-release: $1" >&2
        exit 1
    fi
    echo "::warning::$what not announced in Langsys Logs: $1"
    exit 0
}

package="$(jq -r .name "$root/package.json")"
repo="${GITHUB_REPOSITORY:-$(jq -r '.repository.url // .repository // "" | strings
    | capture("github\\.com[:/](?<r>[^/]+/[^/]+?)(\\.git)?$").r // ""' "$root/package.json")}"
[ -n "$repo" ] || fail "no GitHub repository to link the release to"

secrets=(MATTERMOST_BASE_URL MATTERMOST_BOT_TOKEN MATTERMOST_BOT_CHANNEL_ID)
missing=""
for name in "${secrets[@]}"; do
    value="${!name:-}"
    if [ -z "$value" ] || { [ -n "$dry_run" ] && [ "$value" = false ]; }; then
        missing="${missing:+$missing, }$name"
    fi
done
if [ -n "$missing" ]; then
    [ -n "$dry_run" ] || fail "not available to this repository: $missing"
    note="Not available to this run: $missing. A release run without all three announces nothing; a pull request from a fork never gets them."
    if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::warning::$note"; else echo "$note"; fi
elif [ -n "$dry_run" ]; then
    echo "MATTERMOST_BASE_URL, MATTERMOST_BOT_TOKEN and MATTERMOST_BOT_CHANNEL_ID are set for this run."
fi

# The whole seconds since this run started, or nothing when they cannot be read: no run, an
# answer from GitHub that is not a run with its start, or a start that is not in the past.
duration() {
    local run="${GITHUB_RUN_ID:-}" started now
    [ -n "$run" ] || return 0
    started="$(gh api "repos/$repo/actions/runs/$run" 2>/dev/null |
        jq -r '.run_started_at | strings | fromdateiso8601' 2>/dev/null)" || return 0
    [[ "$started" =~ ^[0-9]+$ ]] || return 0
    now="$(date +%s)"
    [ "$now" -ge "$started" ] || return 0
    echo $((now - started))
}

# The payload as Mattermost's POST /posts takes it, for channel $1; the message ($message,
# a JSON string) goes in on stdin.
payload() {
    jq -c --arg channel "$1" '{channel_id: $channel, message: .}' <<<"$message"
}

# Prints the message and its payload in a dry run, and posts it otherwise; $1 says what was
# posted.
deliver() {
    if [ -n "$dry_run" ]; then
        # The notes print as they are; on a runner a line of them starting with "::" would run
        # as a workflow command, so commands stay off while they print.
        local end_token=""
        if [ -n "${GITHUB_ACTIONS:-}" ]; then
            end_token="announce-release-$RANDOM$RANDOM$RANDOM"
            echo "::stop-commands::$end_token"
        fi
        if [ -n "$failed" ]; then
            echo "Dry run: a release run that failed posts this to Langsys Logs."
        else
            echo "Dry run: a release run posts this to Langsys Logs."
        fi
        echo
        jq -r . <<<"$message"
        echo
        echo "Payload:"
        payload '<MATTERMOST_BOT_CHANNEL_ID>'
        if [ -n "$end_token" ]; then echo "::$end_token::"; fi
        exit 0
    fi

    # The token goes to curl as a header file from printf, a builtin, so no process list shows
    # it. curl's own error output stays silent, since it can name the host.
    local status
    status="$(payload "$MATTERMOST_BOT_CHANNEL_ID" | curl -sS -o /dev/null -w '%{http_code}' --max-time 30 \
        -X POST -H 'Content-Type: application/json' \
        -H @<(printf 'Authorization: Bearer %s\n' "$MATTERMOST_BOT_TOKEN") \
        --data-binary @- "${MATTERMOST_BASE_URL%/}/posts" 2>/dev/null)" ||
        fail "Mattermost could not be reached"
    case "$status" in
        2??) echo "$1" ;;
        *) fail "Mattermost answered HTTP $status" ;;
    esac
    exit 0
}

if [ -n "$failed" ]; then
    job="${FAILED_JOB:-}"
    [ -n "$job" ] || fail "no failed job to name"
    run="${GITHUB_RUN_ID:-}"
    [ -n "$run" ] || fail "no run to link"
    version="${RELEASE_VERSION:-}"
    if node "$root/_dev_/release-plan.mjs" --withheld >/dev/null 2>&1; then
        echo "HEAD carries [bump:none], so this merge releases nothing and its failed run is not announced."
        exit 0
    fi
    message="$(jq -n -c --arg package "$package" --arg version "$version" --arg job "$job" \
        --arg run "$run" --arg url "https://github.com/$repo/actions/runs/$run" --arg duration "$(duration)" '
        "##### \($package) - :rotating_light: Release \(if $version == "" then "" else "v" + $version + " " end)failed"
            + (if $version == "" then "" else "\n`Version` \($version)" end)
            + "\n`Failed at` \($job)"
            + "\n`Run` [\($run)](\($url))"
            + (if $duration == "" then "" else "\n`Duration` \($duration)s" end)
    ')" || fail "the message could not be built"
    deliver "Announced in Langsys Logs that the $package release failed."
fi

# The release, read back from GitHub into a file: its notes reach jq from there.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
release="$work/release.json"
tag="${1:-}"
if [ -n "$tag" ]; then
    path="repos/$repo/releases/tags/$tag"
elif [ -n "$dry_run" ]; then
    path="repos/$repo/releases/latest"
else
    fail "no release tag to announce"
fi
if gh api "$path" >"$work/answer.json" 2>/dev/null; then
    jq -e 'type == "object"' "$work/answer.json" >/dev/null 2>&1 || fail "GitHub's answer is not a release"
    jq '{release: .}' "$work/answer.json" >"$release"
elif [ -n "$dry_run" ] && [ -n "$tag" ]; then
    echo "$tag has no release; reading it as one with empty notes."
    jq -n --arg tag "$tag" '{release: {tag_name: $tag, body: ""}}' >"$release"
else
    fail "the release could not be read from GitHub"
fi
tag="$(jq -r '.release.tag_name // "" | strings' "$release")"
[ -n "$tag" ] || fail "the release holds no tag_name"
version="${tag#v}"

# One registry read, ended after $read_limit seconds whatever the registry does: npm's
# --fetch-timeout starts again with every byte that arrives, so it alone cannot end a read
# from a registry that trickles. The read is watched from here, every 0.1 s, so nothing is
# left running when it ends, and ends after $read_limit seconds of those pauses, or by the
# clock once more than $read_limit seconds have passed, since a loaded machine stretches
# each pause.
listed() {
    npm view "$package@$version" version --prefer-online --fetch-retries=0 --fetch-timeout=20000 \
        >/dev/null 2>&1 </dev/null &
    local reader=$! ticks=0 status=0 start=$SECONDS
    while kill -0 "$reader" 2>/dev/null; do
        if [ "$ticks" -ge $((read_limit * 10)) ] || [ $((SECONDS - start)) -gt "$read_limit" ]; then
            kill "$reader" 2>/dev/null || true
            break
        fi
        sleep 0.1
        ticks=$((ticks + 1))
    done
    wait "$reader" 2>/dev/null || status=$?
    return "$status"
}

# npm publish returns before every registry read lists the new version, so the post waits
# for it: a reader who installs from the post gets the version it names. A dry run reads once.
deadline=$((SECONDS + window))
until listed; do
    if [ -n "$dry_run" ] || [ "$SECONDS" -ge "$deadline" ]; then
        if [ -n "$dry_run" ]; then
            echo "npm does not list $package@$version; a real run waits up to five minutes for it, then posts."
        else
            echo "::warning::npm did not list $package@$version within $window seconds; announcing anyway"
        fi
        break
    fi
    pause=$((deadline - SECONDS))
    sleep $((pause < 10 ? pause : 10))
done

# The notes lose carriage returns and trailing blank lines, in linear time (jq's regular
# expressions slow sharply on long input, so they see only the cut text), and are cut at
# 3,000 code points, ending in an ellipsis. They come last, below the facts, so a code block
# or a list the cut leaves open runs to the end of the post and holds only notes. Nothing is
# appended to close it: whether a cut leaves a code block open depends on how CommonMark reads
# list items (a fence on the marker line, lazy continuation lines, tabs), and a closing fence
# written where no block was open would open one. Every @ before all, channel or here, in any
# case and written as itself or with character references, gets a zero-width space, so the notes
# never notify the whole channel.
message="$(jq -c --arg package "$package" --arg version "$version" --arg repo "$repo" --arg duration "$(duration)" '
    def rstrip_ws:
        explode as $c
        | (first(range(($c | length) - 1; -1; -1) | select($c[.] | IN(9, 10, 11, 12, 13, 32) | not)) // -1) as $i
        | $c[0:$i + 1] | implode;
    def cut($n): if length <= $n then . else .[0:$n] + "…" end;
    # Mattermost decodes character references before it looks for mentions, and joins the text
    # around them, so the @ counts as itself, as a decimal or hexadecimal reference with any
    # leading zeros, or as &commat;, and each letter of all, channel or here as itself or as its
    # reference, in any case. The zero-width space goes after the @ as written.
    def hex: [(. / 16 | floor), (. % 16)] | map("0123456789abcdef"[.:. + 1]) | add;
    def letter: explode[0] as $c | [$c, $c - 32]
        | "(?:" + ([$c] | implode) + (map("|&#0*\(.);|&#x0*\(hex);") | add) + ")";
    def mention: "(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<word>"
        + (["all", "channel", "here"] | map(split("") | map(letter) | add) | join("|")) + ")";
    def quiet_mentions: gsub(mention; "\(.at)\u200b\(.word)"; "i");

    .release as $release
    | ($release.body | strings // ""
        | split("\r") | join("")
        | rstrip_ws
        | cut(3000)
        | quiet_mentions
    ) as $notes
    | "##### \($package) - :rocket: Release v\($version) successful"
        + "\n`Version` \($version)"
        + (if $duration == "" then "" else "\n`Duration` \($duration)s" end)
        + "\n`Registry` [npm](https://www.npmjs.com/package/\($package)/v/\($version))"
        + "\n`Release notes` [GitHub](https://github.com/\($repo)/releases/tag/\($release.tag_name))"
        + (if $notes == "" then "" else "\n\n**Changes:**\n" + $notes end)
' "$release")" || fail "the message could not be built"

deliver "Announced $package $version in Langsys Logs."
