#!/usr/bin/env bash
# Checks that CHANGELOG.md (Keep a Changelog 1.1.0, https://keepachangelog.com/en/1.1.0/) has a
# release section for a version before it is published:
#   - the newest versioned section (the first "## [x" heading after "## [Unreleased]") is
#     "## [<version>] - YYYY-MM-DD", and
#   - the file defines the "[<version>]: <url>" link that heading points to.
#
# Usage: check-changelog.sh <version> [changelog file, default CHANGELOG.md]
set -euo pipefail

version="${1:?usage: check-changelog.sh <version> [changelog]}"
file="${2:-CHANGELOG.md}"

if [ ! -f "$file" ]; then
  echo "::error::$file not found. Add a '## [$version] - YYYY-MM-DD' section (see https://keepachangelog.com/en/1.1.0/)."
  exit 1
fi

# Versioned headings start with a digit; this skips "## [Unreleased]".
latest=$(grep -m1 -E '^## \[[0-9]' "$file" || true)
prefix="## [$version] - "
date="${latest#"$prefix"}"
if [ "$latest" = "$date" ] || ! [[ "$date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "::error file=$file::The newest release section is '${latest:-missing}'; expected '${prefix}YYYY-MM-DD'. Move the changes from [Unreleased] into it."
  exit 1
fi

# Link labels are case-insensitive in Markdown.
if ! grep -qiF -- "[$version]: " "$file"; then
  echo "::error file=$file::No link for [$version]. Add '[$version]: https://github.com/<owner>/<repo>/compare/v<previous>...v$version' at the end."
  exit 1
fi

echo "$file has the section '$latest'."
