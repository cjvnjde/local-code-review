#!/usr/bin/env bash
# Run once against the integrated checkout after all writers finish.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
bun run check

scratch="$(mktemp -d "${TMPDIR:-/tmp}/lcr-orchestrate.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
bun run build -- --outfile "$scratch/lcr"
cd "$scratch"
./lcr --version
./lcr --help
