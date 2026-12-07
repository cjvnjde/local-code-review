#!/usr/bin/env bash
# description: Run lcr's full Bun check and exercise its standalone executable.
# args: none
set -eu
. "${ORCH_LIB:-$(dirname "$0")/../../scripts/job-lib.sh}"

cd "$(git rev-parse --show-toplevel)" || exit 1
scratch=$(mktemp -d) || exit 1
trap 'rm -rf "$scratch"' EXIT

standalone() {
  bun run build -- --outfile "$scratch/lcr" &&
    (cd "$scratch" && ./lcr --version && ./lcr --help)
}

step repository bun run check
step standalone standalone
finish
