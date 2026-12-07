#!/usr/bin/env bash
# Compatibility entry point for the original project-local check command.
exec bash "$(dirname "$0")/../assets/jobs/check.sh" "$@"
