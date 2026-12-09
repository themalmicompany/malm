# Changelog

## [0.2.2](https://github.com/themalmicompany/malm/compare/v0.2.1...v0.2.2) (2026-12-09)


### Bug Fixes

* **cli:** download a run whose trial lost its evidence ([#207](https://github.com/themalmicompany/malm/issues/207)) ([#225](https://github.com/themalmicompany/malm/issues/225)) ([365bb35](https://github.com/themalmicompany/malm/commit/365bb350dda934821368f784f99aabef1052ff9e))
* **evals:** end a stuck trial so its run settles and stays readable ([#207](https://github.com/themalmicompany/malm/issues/207)) ([#222](https://github.com/themalmicompany/malm/issues/222)) ([93f8259](https://github.com/themalmicompany/malm/commit/93f825991ed8421ba96e3a6ecdd0c4036cc7f994))
* **evals:** remove fixed disk caps from preparation and the image builder ([#240](https://github.com/themalmicompany/malm/issues/240)) ([bce51ca](https://github.com/themalmicompany/malm/commit/bce51caf6b6ea9741a39cbc9adad458f7382886c))
* **release:** wait for npm to show a new version before verifying it ([#235](https://github.com/themalmicompany/malm/issues/235)) ([6d02cdf](https://github.com/themalmicompany/malm/commit/6d02cdf3d68aa70a2460da7bf955b78b02725f0d))

## [0.2.1](https://github.com/themalmicompany/malm/compare/v0.2.0...v0.2.1) (2026-12-09)


### Bug Fixes

* **api:** report discovery and claim share one held-attempt rule ([#221](https://github.com/themalmicompany/malm/issues/221)) ([b4d0cc9](https://github.com/themalmicompany/malm/commit/b4d0cc9266058344314fbe86c6469bcb2d9f9a03))
* **cli:** server up starts a stopped local cluster ([#232](https://github.com/themalmicompany/malm/issues/232)) ([b16770c](https://github.com/themalmicompany/malm/commit/b16770c5a8921b5f013fb95c0743196c86d1236f))

## [0.2.0](https://github.com/themalmicompany/malm/compare/v0.1.1...v0.2.0) (2026-12-09)


### Upgrading

Breaking changes:

- `malm plan` commands are removed. Use `malm ai-providers add claude-plan` and `malm ai-providers remove claude-plan`.
- `server up` and `server reset` no longer take admin or Claude plan options, and they no longer prompt for provider keys.
- `eval execute --claude-plan` is removed. Runs use the Claude plan automatically when one is set up.
- On the local server, the CLI keeps its API key in a file under `~/.malm/` instead of the keychain.

To update: run `malm server up`, then `malm ai-providers add <anthropic|openai|deepseek|claude-plan>`.

### Features

* **cli:** Claude plan, served models and status in ai-providers ([#197](https://github.com/themalmicompany/malm/issues/197)) ([2a61040](https://github.com/themalmicompany/malm/commit/2a61040c213fdca9545a4765ea05f8513ba2e6bc))
* **cli:** generate the admin and save an API key for the local server ([#170](https://github.com/themalmicompany/malm/issues/170)) ([d60ea89](https://github.com/themalmicompany/malm/commit/d60ea89cb6f96f05a330742b6bc4023d0e8336ac))
* **cli:** hint how to add the Malm Skills ([#109](https://github.com/themalmicompany/malm/issues/109)) ([ae04df3](https://github.com/themalmicompany/malm/commit/ae04df3959053ca1406664360009b292e761a2de))
* **cli:** manage AI provider API keys on a running local server ([#191](https://github.com/themalmicompany/malm/issues/191)) ([a9698c3](https://github.com/themalmicompany/malm/commit/a9698c3658663302b175ac92d09fb5802854fbcd))
* **cli:** server up without providers; first ai-providers add installs the controller ([#195](https://github.com/themalmicompany/malm/issues/195)) ([5c6f6ce](https://github.com/themalmicompany/malm/commit/5c6f6cec46d4f09c0f49b87502da07f54960528b))
* **cli:** show progress while login waits for approval ([#163](https://github.com/themalmicompany/malm/issues/163)) ([37d8e94](https://github.com/themalmicompany/malm/commit/37d8e94f82fc9478162955b5d1a51032b87df773)), closes [#74](https://github.com/themalmicompany/malm/issues/74)
* **release:** refuse to overwrite a published image tag and check the release environment's branch policy ([#88](https://github.com/themalmicompany/malm/issues/88)) ([8bc7bbf](https://github.com/themalmicompany/malm/commit/8bc7bbfd600dca6f2ab1f4adb0a3240d65e57666))
* reviews and AI analysis on a Claude plan ([#167](https://github.com/themalmicompany/malm/issues/167) C) ([#198](https://github.com/themalmicompany/malm/issues/198)) ([64a9fca](https://github.com/themalmicompany/malm/commit/64a9fcacea77f0a5c0bc6df6719b3e9e577d4a8b))


### Bug Fixes

* **api:** allow 30 email sign-ins per minute per client address ([#173](https://github.com/themalmicompany/malm/issues/173)) ([2102c98](https://github.com/themalmicompany/malm/commit/2102c980a9eead4a3902be153f50213e5d4f3079))
* **api:** report AI_PROVIDER_MISSING when the server has no AI provider ([#184](https://github.com/themalmicompany/malm/issues/184)) ([0f52610](https://github.com/themalmicompany/malm/commit/0f52610c387ad26dc1074b49c65f1125a5d331b2))
* **api:** return the connection revision in the execution preview ([#158](https://github.com/themalmicompany/malm/issues/158)) ([fe383cd](https://github.com/themalmicompany/malm/commit/fe383cd8e3ead658d9207f8b7ede4551e92ad52e))
* **api:** saved reviewers of a plan run use a per-run copy of the plan Secret ([#203](https://github.com/themalmicompany/malm/issues/203)) ([35652ac](https://github.com/themalmicompany/malm/commit/35652ac79660179e27016bb6b4871032a84a312f))
* **api:** size a rerun with the submit resource profile ([#152](https://github.com/themalmicompany/malm/issues/152)) ([f83b78e](https://github.com/themalmicompany/malm/commit/f83b78e3da2de1b22c799498d0b52ede3dd39665))
* **chart:** give core pods a higher priority and ephemeral-storage requests ([#81](https://github.com/themalmicompany/malm/issues/81)) ([ec1f52c](https://github.com/themalmicompany/malm/commit/ec1f52cda15c7c1f7fca4117f0ab722f8a53bda6))
* **ci:** acceptance scripts add providers with ai-providers after server up ([#199](https://github.com/themalmicompany/malm/issues/199)) ([230016f](https://github.com/themalmicompany/malm/commit/230016f822ec84ffc092ba8d1a7126ed35258bd5))
* **cli:** link project Skills for Claude Code on eval setup ([#98](https://github.com/themalmicompany/malm/issues/98)) ([66b23ff](https://github.com/themalmicompany/malm/commit/66b23ffb9d6c922b847d2d3bd81fbebe37e0c9ce))
* **cli:** load containerd's default AppArmor profile before a keyless cluster starts ([#176](https://github.com/themalmicompany/malm/issues/176)) ([ace43e9](https://github.com/themalmicompany/malm/commit/ace43e989a94f531cceb6f01dc95ce21d42540cf))
* **cli:** local sign-in uses the key file; next_action says who acts; status covers sign-in ([#196](https://github.com/themalmicompany/malm/issues/196)) ([55cbca8](https://github.com/themalmicompany/malm/commit/55cbca84814baba2095d8419c632a418943a540c))
* **cli:** pull released images on each node instead of importing them ([#168](https://github.com/themalmicompany/malm/issues/168)) ([0e6a223](https://github.com/themalmicompany/malm/commit/0e6a22357cddb8f9b5df2b1bc489b039315ed288))
* **cli:** replace a refused local server API key on server up ([#189](https://github.com/themalmicompany/malm/issues/189)) ([b5efaa5](https://github.com/themalmicompany/malm/commit/b5efaa5bab1d8f2d45e0e9db69192a9d5964ec84))
* **cli:** say not signed in when no credential is saved ([#162](https://github.com/themalmicompany/malm/issues/162)) ([e1939e4](https://github.com/themalmicompany/malm/commit/e1939e447e14302c19d33e0f2488f289c83f55aa))
* **cli:** warn in server status when a node reports disk or memory pressure ([#153](https://github.com/themalmicompany/malm/issues/153)) ([7a372fc](https://github.com/themalmicompany/malm/commit/7a372fcbad982f319df1504efab2d988d97b07d7))
* **cli:** warn in server status when the AppArmor profiles are no longer loaded ([#155](https://github.com/themalmicompany/malm/issues/155)) ([f538a25](https://github.com/themalmicompany/malm/commit/f538a250c38ef2b2a80bf521e4cd0f7d31bfdc75))
* **evals:** capture trials with more than 128 files ([#160](https://github.com/themalmicompany/malm/issues/160)) ([b514237](https://github.com/themalmicompany/malm/commit/b514237345dffea1d2a89743b72fc9b7866f9a01))
* **evals:** end a trial with no provider credit as MODEL_PROVIDER_CREDIT_EXHAUSTED ([#178](https://github.com/themalmicompany/malm/issues/178)) ([0d94b0a](https://github.com/themalmicompany/malm/commit/0d94b0acaffeb2d80437f4e8292b7833d3caf610))
* **infra:** ship /etc/apparmor/parser.conf in the local node image ([#89](https://github.com/themalmicompany/malm/issues/89)) ([a13582c](https://github.com/themalmicompany/malm/commit/a13582cbc48f0cbbf254d92dc4ff008e0d2eea23))

## [0.1.1](https://github.com/themalmicompany/malm/compare/v0.1.0...v0.1.1) (2026-12-07)


### Upgrading

- Finish or cancel running executions first. `malm server up` refuses to change the controller while executions are active.
- A cluster created before 0.1.1 needs `malm server down` and `malm server up` once if it doesn't come back after a host reboot. Clusters created with 0.1.1 keep their node address across reboots.
- Known limit: at high concurrency on one machine, a run can hang. It was seen at concurrency 9 on 8 cores and 15 GB. Start with concurrency 3 or lower on a laptop.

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
