# 1. License everything under Apache-2.0

**Status:** accepted, December 2026. This supersedes an earlier split, where the
CLI was Apache-2.0 and the server was AGPL-3.0, with a CLA.

## Context

Malm has two kinds of users. Developers install the CLI into their own projects
and pipelines. Operators self-host the server. A split license and a CLA add
review work for every contributor and adopter, and they slow down the launch.

## Decision

- All code in the repository is Apache-2.0. The docs are CC-BY-4.0.
- Contributions are accepted under the same licenses. There is no CLA.
- If paid-only features exist later, they will live in a separate `ee/` folder
  under their own license. That boundary will get its own record.

## Consequences

- One license covers the CLI, the server and their shared packages. Code can move
  between them freely.
- Adopters and contributors face no copyleft obligations and no agreement to sign.
- Anyone, including a competitor, may host Malm. Malm Cloud competes on running
  it well, not on license terms.
