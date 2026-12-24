# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `format()` and autocomplete (`typeChar`, `applySuggestion`, `finishValue`) now ensure spaces between `field`, `operator`, and `values` as well as inside condition parentheses (`( host_name = "john" )`, `( NOT host_name = "john" )`) across the entire query, while keeping `stringify()` and multi-value list parentheses (`status = (401, 403)`) unchanged.
- `highlight()` and autocomplete now handle non-English and mixed-script field keywords (e.g. `主機名稱`, `來源IP`, `HTTP方法`) consistently with English field names (highlighted as `field` instead of `invalid`, recognized as `step: 'field'`, and auto-spaced around parentheses/operators, including after IME `compositionend` in `index.html`).
- Export `isRawFieldName(name)` and `RAW_NAME` from the package entry point so UIs can validate `raw.` field names with the exact same rule as `setRawFields` and `parse`.
- `highlight()` now keeps coloring trailing `AND`/`OR` conditions normally after a bare word (e.g. `威脅 AND msg : "x"`), and `parse()` reports `missing_operator` (with the full-text-search hint when alone) for bare non-ASCII words without an operator, matching English behavior while still reporting `invalid_field` when followed by an operator (e.g. `欄位 = 1`).

### Fixed

- `validate()` now reports `missing_value` for hand-built `compare` nodes with empty `values`, and `multi_value_compare` when `>`, `>=`, `<`, or `<=` has more than one value (#7).

## [0.2.0] - 2026-12-22

### Added

- `suggest()` returns `step: 'field'` with the typed non-English text as `keyword` in the field position,
  so a UI can filter fields by translated names; `applySuggestion()` replaces that text with the field name.
- Parts of a `raw.` field name may start with a digit (`raw.2fa_enabled`); other field names still may not.

## [0.1.2] - 2026-12-10

### Fixed

- `stringify()` now escapes stray backslashes in `:` patterns (while preserving valid `\\` and `\*`
  escapes), preventing hand-built ASTs from breaking out of CQL string literals (#19, #20).

## [0.1.1] - 2026-12-10

### Changed

- Published from GitHub Actions, with npm provenance. The package itself is the same as 0.1.0.

## [0.1.0] - 2026-12-10

First release.

### Added

- Parse and validate CQL queries (see `cql.md`): syntax, field names and value types, with
  error positions and suggested fixes. `CqlCompiler` keeps the field list; `check`, `parse` and
  `validate` are also exported as functions.
- `raw.*` fields: allowed by default (`allowRaw`), and given a type at run time with
  `setRawFields`.
- Building a backend query from the validated tree: `CqlCompiler#resolveField` and
  `fieldResolver` give each field's spelling in the field list, whether it is a `raw.*` field,
  and its type.
- Editor support: autocomplete (`suggest`, `applySuggestion`, `finishValue`, `typeChar`), syntax
  highlighting (`highlight`) and multi-line formatting (`format`).
- Helpers: `quote`, `checkRegex`, `isIP`, `isCidr` and `stringify`.
- The grammar in EBNF (in `cql.md`) and test cases as data (`spec/cases.json`), both exported,
  for other implementations to check against.
- ESM and CommonJS builds with TypeScript types, for Node.js 24 and later; no runtime
  dependencies. A browser bundle and demo page: https://zuin-technology.github.io/cql-nodejs

[Unreleased]: https://github.com/zuin-technology/cql-nodejs/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/zuin-technology/cql-nodejs/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/zuin-technology/cql-nodejs/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/zuin-technology/cql-nodejs/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/zuin-technology/cql-nodejs/releases/tag/v0.1.0
