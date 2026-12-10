#!/usr/bin/env bash
#
# Publishes the version _dev_/release-plan.mjs worked out (SDK spec REL-2), then tags HEAD and
# makes the GitHub release: the release run in publish.yml runs it once the tests have passed.
#
#   RELEASE_VERSION=X.Y.Z RELEASE_SUMMARY_FILE=<file> _dev_/release-publish.sh
#
#   RELEASE_LATEST  "false" when a higher version tag exists, so the release is not marked
#                   GitHub's latest (a re-run that makes an older version's missing release)
#   GH_TOKEN        the workflow's token, which may push a tag and make a release
#
# The version is written into package.json for the publish and never committed: it lives in
# its tag. npm publishes first and the tag follows, so a publish that fails leaves the version
# free for the next run. A HEAD that already carries the tag is a re-run: npm publishes only
# when the registry lacks the version, the tag is not pushed again, and the release is made
# only when the tag has none. A version npm lists for a HEAD without its tag holds other code,
# so the run fails before it publishes. The notes reach gh from the summary file, never as an
# argument.

set -euo pipefail

fail() {
    echo "::error::$1"
    exit 1
}

version="${RELEASE_VERSION:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "no version to release"
notes="${RELEASE_SUMMARY_FILE:-}"
[ -n "$notes" ] && [ -r "$notes" ] || fail "no summary file to make the release from"
tag="v$version"
package="$(jq -r .name package.json)"
head="$(git rev-parse HEAD)"

tagged=""
if at="$(git rev-parse -q --verify "refs/tags/$tag^{commit}")"; then
    [ "$at" = "$head" ] || fail "$tag is already a tag, on another commit. Nothing is published."
    tagged=1
fi

# Whether npm lists the version: yes, no (its E404), or a failure, since a read that fails
# says nothing either way.
answer="$(npm view "$package@$version" version --json --prefer-online --fetch-timeout=20000 --fetch-retries=0 2>/dev/null)" &&
    listed=yes || listed=no
if [ "$listed" = no ] && ! jq -e '.error.code == "E404"' <<<"$answer" >/dev/null 2>&1; then
    fail "npm could not be asked whether it lists $package@$version. Nothing is published."
fi

if [ "$listed" = yes ]; then
    [ -n "$tagged" ] || fail "npm already lists $package@$version, and HEAD has no $tag: that version holds other code. Nothing is published."
    echo "npm already lists $package@$version; it is not published again."
else
    npm pkg set "version=$version"
    npm publish --provenance
fi

if [ -n "$tagged" ]; then
    echo "HEAD already carries $tag."
else
    git tag "$tag" "$head"
    git push origin "refs/tags/$tag"
fi

if gh release view "$tag" --json tagName >/dev/null 2>&1; then
    echo "$tag already has a GitHub release; it is left as it is."
else
    gh release create "$tag" --verify-tag --target "$head" --title "$tag" --notes-file "$notes" \
        --latest="${RELEASE_LATEST:-true}"
fi
