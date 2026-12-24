#!/usr/bin/env bash
# Whole-project TypeScript check, test files included.
#
# `next build` only type-checks files reachable from the app's import graph, so a test
# file (outside that graph but inside tsconfig's include) can carry type errors and still
# pass CI green. This runs `tsc -p tsconfig.json --noEmit` over everything tsconfig includes
# — app code AND test files — so those errors are caught before merge.
#
# The body lives here rather than inline in .github/workflows/ci.yml to keep that workflow
# file lean and well under GitHub's 500 KB hard limit (see
# scripts/ci-verify-m681-group-storage.sh for the same convention).
#
# Mirrors the `typecheck` npm script. The heap bump matches the Build step: the whole-project
# check needs more than Node's default ~4 GB or it OOMs on this repo.
set -euo pipefail

export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=6144}"
npm run typecheck
