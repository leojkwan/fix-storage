# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `--folder PATH` ranks the ten largest direct children of a project in text or JSON. It runs without the disk-clean helper or graphical terminal.
- Producers screen, the new default: free space against a floor and a target, failing producers by owner, and disk-clean receipts with df-measured freed space. Plans are never counted as freed. `--plain` and `--json` print the same summary.
- `--scan` opens the folder browser, which is no longer the default because it runs `du`.

### Changed

- The folder browser no longer has a junk-only filter or a reclaimable total, and last-opened age is shown as a fact rather than turned into an "unused" label.

### Fixed

- The installer now checks the downloaded package against the release's published `.sha256` and stops on a mismatch.

## [0.1.0] - 2026-11-14

### Added

- Interactive disk view with a live dot-matrix meter, a category list and a folder browser you can dive into at any depth.
- Culprit finder: shows which nested folder or file holds most of a folder's space; `g` jumps straight to it.
- Labels on every item (`junk`, `unused`, `system`) with a one-line reason, plus a filter (`f`) to show only junk and unused.
- Last-used ages from Spotlight's last-opened dates, falling back to modification time.
- Reveal in Finder, move to Trash, and delete for good (caches and Trash only), each behind a second keypress.
- One-step clearing of caches and emptying the Trash.
- `--dry-run`, `--demo`, `--plain` and `--json` modes.
- `curl | sh` installer with `--version` and `--uninstall`.

[Unreleased]: https://github.com/govijr/fix-storage/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/govijr/fix-storage/releases/tag/v0.1.0
