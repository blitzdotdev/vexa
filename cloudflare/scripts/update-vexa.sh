#!/bin/bash
# Take in a Vexa release: merge its tag, use its bot image, run the tests. Commits the merge; leaves the new tag in the
# Dockerfiles uncommitted, for you to look at with the test results.
set -euo pipefail

tag="${1:?usage: scripts/update-vexa.sh <tag of a release, e.g. v1.0.3>}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || { echo "not a release tag: $tag" >&2; exit 1; }
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || { echo "commit your changes first" >&2; exit 1; }

docker manifest inspect "vexaai/vexa-bot:$tag" > /dev/null || { echo "Vexa has published no bot image $tag" >&2; exit 1; }
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then git fetch --unshallow origin; fi
git fetch https://github.com/Vexa-ai/vexa "refs/tags/$tag:refs/tags/$tag"
git merge --no-edit "$tag"

sed -i.bak "s#^FROM vexaai/vexa-bot:.*#FROM vexaai/vexa-bot:$tag#" container/Dockerfile test/e2e/Dockerfile
rm container/Dockerfile.bak test/e2e/Dockerfile.bak

npm install
npm run check
npm test
npm run test:e2e
echo "Vexa $tag passes. Look at git diff, commit, and deploy."
