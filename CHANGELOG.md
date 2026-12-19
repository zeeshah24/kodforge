# Changelog

Notable user-facing changes are recorded here.

## [Unreleased]

### Added

- (#8) Small repairs can use a bounded bugfix track, per-run budget, and lower-cost review model.
- (#9) New projects can scaffold a minimal testable base before feature implementation.
- (#10) Local run metrics include timing, cost estimates, test-first evidence, and archived-run totals.
- Pull requests run the smoke suite on Linux, macOS, and Windows with Node.js 18 and 22.
- Contributor guidance, issue forms, and a pull request checklist are available in the repository.

### Changed

- (#6) Community-safe defaults and configurable test and failure patterns support common multi-stack projects.
- The phase CLI is split into focused modules without changing its commands or behavior.

### Security

- (#5) Guard errors deny unsafe tool calls during active workflows, and only a real human answer can approve a plan.

### Fixed

- Rust panic thread IDs no longer create distinct failure signatures, and dependency-policy assessment errors fail closed when enforcement applies.

## [0.1.0]

- Initial release.
