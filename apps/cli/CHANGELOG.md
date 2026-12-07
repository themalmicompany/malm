# Changelog

## [0.1.1](https://github.com/themalmicompany/malm/compare/v0.1.0...v0.1.1) (2026-12-07)


### Features

* **cli:** `malm server up` pulls prebuilt server images instead of building them (FOUND-441) ([#13](https://github.com/themalmicompany/malm/issues/13)) ([a31ac52](https://github.com/themalmicompany/malm/commit/a31ac52))
* **release:** releases publish the server images to GHCR for amd64 and arm64 (FOUND-439, FOUND-440) ([#8](https://github.com/themalmicompany/malm/issues/8)) ([523a76f](https://github.com/themalmicompany/malm/commit/523a76f))

### Bug Fixes

* **evals:** authorized OAuth Connections reach trials (FOUND-415) ([#12](https://github.com/themalmicompany/malm/issues/12)) ([f830821](https://github.com/themalmicompany/malm/commit/f830821))
* **evals:** mount the plan Secret only on Claude Code pods, so mixed-agent `--claude-plan` runs work (FOUND-437) ([#3](https://github.com/themalmicompany/malm/issues/3)) ([2ef9859](https://github.com/themalmicompany/malm/commit/2ef9859))
* **cli:** hints quote only arguments that need it, and `eval setup` has a way out of the resume loop (FOUND-444) ([#10](https://github.com/themalmicompany/malm/issues/10)) ([db5c5c6](https://github.com/themalmicompany/malm/commit/db5c5c6))
* **docs:** document matcher, JSON output and setup input rules ([#2](https://github.com/themalmicompany/malm/issues/2)) ([84a4b18](https://github.com/themalmicompany/malm/commit/84a4b18))

## Changelog

Malm is pre-1.0 and has no date for 1.0. A minor release (`0.N.0`) may break the
CLI, the HTTP API or `eval.json`, and its notes say how to update. A patch
release (`0.N.x`) never breaks an existing setup. See
[Versioning and stability](https://docs.malmhq.com/project/versioning).
