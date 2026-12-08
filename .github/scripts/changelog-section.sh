#!/usr/bin/env bash
# Prints the body of a version's section in CHANGELOG.md (Keep a Changelog 1.1.0): the lines
# after "## [<version>] - YYYY-MM-DD", up to the next "## [" heading or the link definitions at
# the end, without leading and trailing blank lines. Used for the GitHub Release notes, so the
# CHANGELOG stays the one place the notes are written.
#
# Usage: changelog-section.sh <version> [changelog file, default CHANGELOG.md]
set -euo pipefail

version="${1:?usage: changelog-section.sh <version> [changelog]}"
file="${2:-CHANGELOG.md}"

section=$(awk -v heading="## [$version] - " '
  /^## \[/ { if (found) exit; if (index($0, heading) == 1) { found = 1; next } }
  /^\[[^]]+\]: / { if (found) exit }
  found { lines[++n] = $0 }
  END {
    first = 1; while (first <= n && lines[first] ~ /^[ \t]*$/) first++
    last = n; while (last >= first && lines[last] ~ /^[ \t]*$/) last--
    for (i = first; i <= last; i++) print lines[i]
  }
' "$file")

if [ -z "$section" ]; then
  echo "::error file=$file::No '## [$version] - YYYY-MM-DD' section, or it is empty." >&2
  exit 1
fi
printf '%s\n' "$section"
