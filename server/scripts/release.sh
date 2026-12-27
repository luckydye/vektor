#!/usr/bin/env bash
# Bumps the app patch version, commits it, and pushes the next date-based release tag.
set -euo pipefail

cd "$(dirname "$0")/../.."

git fetch origin --tags

tag="v$(date +%F)"
if git rev-parse --verify --quiet "refs/tags/$tag" > /dev/null; then
  n=1
  while git rev-parse --verify --quiet "refs/tags/$tag.$n" > /dev/null; do
    n=$((n + 1))
  done
  tag="$tag.$n"
fi

next_version="$(bun -e '
  const packageJson = await Bun.file("server/package.json").json();
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(packageJson.version);
  if (!match) throw new Error(`Expected a stable semantic version, received ${packageJson.version}`);
  console.log(`${match[1]}.${match[2]}.${Number(match[3]) + 1}`);
')"
(cd server && bun pm pkg set version="$next_version")

git add server/package.json
git commit -m "release: $tag"
git tag "$tag"
git push origin HEAD "$tag"
