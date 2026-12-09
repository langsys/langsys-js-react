#!/usr/bin/env bash
#
# Announces a release of this package in the Langsys Logs channel in Mattermost, as the
# langsys bot (SDK spec REL-1).
#
#   _dev_/announce-release.sh [event.json]
#
# Reads the release from a GitHub release event: the file named, or $GITHUB_EVENT_PATH.
# Where no release event started the run, the same object from
# `gh api repos/<owner>/<repo>/releases/tags/<tag>`, written to a file as {"release": …},
# reads the same way. Only release.tag_name and release.body are read.
#
#   MATTERMOST_BASE_URL        the Mattermost API root, ending in /api/v4
#   MATTERMOST_BOT_TOKEN       the langsys bot's token
#   MATTERMOST_BOT_CHANNEL_ID  the Langsys Logs channel
#   DRY_RUN=1                  print the payload instead of posting it. A dry run needs only
#                              to know whether each secret is set: a value of "false" (what
#                              `${{ secrets.X != '' }}` gives) or none means it is missing.
#
# The three are repository secrets of the same names. The message is
# "**<package> <version>** released" (" (pre-release)" before "released" when the version
# has a semver pre-release part), then on the next line links to the version on npm and to
# the release, then, after a blank line, the release notes cut at 3,000 code points. It is
# posted once npm lists the version, or when the five-minute window for that ends, with a
# warning.
#
# A real run never exits non-zero: the publish workflow runs it after the version is on
# npm, so a post that fails is a warning, never a failed release. A dry run fails when it
# cannot build the payload, so CI catches a script that no longer builds one. The notes
# reach no command as an argument or an environment variable (Linux caps each at 128 KiB,
# and notes can reach 125,000 characters): jq reads them from the event file. No secret is
# printed, and the token reaches curl as a header file, never as an argument.
#
# RELEASE_POST_WINDOW and RELEASE_POST_READ_LIMIT (seconds; 300 and 30) shorten the wait
# for npm in tests.

set -euo pipefail

dry_run="${DRY_RUN:-}"
root="$(cd "$(dirname "$0")/.." && pwd)"
window="${RELEASE_POST_WINDOW:-300}"
read_limit="${RELEASE_POST_READ_LIMIT:-30}"

fail() {
    if [ -n "$dry_run" ]; then
        echo "announce-release: $1" >&2
        exit 1
    fi
    echo "::warning::The release was not announced in Langsys Logs: $1"
    exit 0
}

event="${1:-${GITHUB_EVENT_PATH:-}}"
[ -n "$event" ] && [ -r "$event" ] || fail "no event file to read the release from"
jq -e . "$event" >/dev/null 2>&1 || fail "the event file is not JSON"
tag="$(jq -r '.release.tag_name // "" | strings' "$event")"
[ -n "$tag" ] || fail "the event holds no release.tag_name"
version="${tag#v}"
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

# One registry read, ended after $read_limit seconds whatever the registry does: npm's
# --fetch-timeout starts again with every byte that arrives, so it alone cannot end a read
# from a registry that trickles. The read is watched from here, every 0.1 s, so nothing is
# left running when it ends.
listed() {
    npm view "$package@$version" version --prefer-online --fetch-retries=0 --fetch-timeout=20000 \
        >/dev/null 2>&1 </dev/null &
    local reader=$! ticks=0 status=0
    while kill -0 "$reader" 2>/dev/null; do
        if [ "$ticks" -ge $((read_limit * 10)) ]; then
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
# 3,000 code points, ending in an ellipsis. They come last, below the links, so a code block
# or a list the cut leaves open runs to the end of the post and holds only notes. Nothing is
# appended to close it: whether a cut leaves a code block open depends on how CommonMark reads
# list items (a fence on the marker line, lazy continuation lines, tabs), and a closing fence
# written where no block was open would open one. Every @ before all, channel or here, in any
# case, gets a zero-width space, so the notes never notify the whole channel.
message="$(jq -c --arg package "$package" --arg version "$version" --arg repo "$repo" '
    def rstrip_ws:
        explode as $c
        | (first(range(($c | length) - 1; -1; -1) | select($c[.] | IN(9, 10, 11, 12, 13, 32) | not)) // -1) as $i
        | $c[0:$i + 1] | implode;
    def cut($n): if length <= $n then . else .[0:$n] + "…" end;
    def quiet_mentions:
        gsub("@(?<m>[Aa][Ll][Ll]|[Cc][Hh][Aa][Nn][Nn][Ee][Ll]|[Hh][Ee][Rr][Ee])"; "@​\(.m)");

    .release as $release
    | ($release.body | strings // ""
        | split("\r") | join("")
        | rstrip_ws
        | cut(3000)
        | quiet_mentions
    ) as $notes
    | "**\($package) \($version)**"
        + (if $version | test("^[0-9]+\\.[0-9]+\\.[0-9]+-") then " (pre-release)" else "" end)
        + " released"
        + "\n[npm](https://www.npmjs.com/package/\($package)/v/\($version))"
        + " · [Release notes](https://github.com/\($repo)/releases/tag/\($release.tag_name))"
        + (if $notes == "" then "" else "\n\n" + $notes end)
' "$event")" || fail "the message could not be built"

# The payload as Mattermost's POST /posts takes it, for channel $1; the message ($message,
# a JSON string) goes in on stdin.
payload() {
    jq -c --arg channel "$1" '{channel_id: $channel, message: .}' <<<"$message"
}

if [ -n "$dry_run" ]; then
    # The notes print as they are; on a runner a line of them starting with "::" would run as
    # a workflow command, so commands stay off while they print.
    end_token=""
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
        end_token="announce-release-$RANDOM$RANDOM$RANDOM"
        echo "::stop-commands::$end_token"
    fi
    echo "Dry run: a release run posts this to Langsys Logs."
    echo
    jq -r . <<<"$message"
    echo
    echo "Payload:"
    payload '<MATTERMOST_BOT_CHANNEL_ID>'
    if [ -n "$end_token" ]; then echo "::$end_token::"; fi
    exit 0
fi

# The token goes to curl as a header file from printf, a builtin, so no process list shows it.
# curl's own error output stays silent, since it can name the host.
status="$(payload "$MATTERMOST_BOT_CHANNEL_ID" | curl -sS -o /dev/null -w '%{http_code}' --max-time 30 \
    -X POST -H 'Content-Type: application/json' \
    -H @<(printf 'Authorization: Bearer %s\n' "$MATTERMOST_BOT_TOKEN") \
    --data-binary @- "${MATTERMOST_BASE_URL%/}/posts" 2>/dev/null)" ||
    fail "Mattermost could not be reached"
case "$status" in
    2??) echo "Announced $package $version in Langsys Logs." ;;
    *) fail "Mattermost answered HTTP $status" ;;
esac
