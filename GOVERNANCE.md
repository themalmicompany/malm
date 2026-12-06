# Governance

Malm is maintained by Malm Wealth Oy and led by its maintainers. This page
explains who decides what, how changes are accepted, and how the maintainer
group grows.

## Maintainers

The current maintainers are:

- Duc Ngo ([@DwcQuocXa](https://github.com/DwcQuocXa))
- [@nguyenfamj](https://github.com/nguyenfamj)

Both are code owners for the repository. They review pull requests, triage
issues, decide releases and apply this document.

## How decisions are made

Malm is maintainer-led. Maintainers make product and technical decisions, and
record the reason in the issue, discussion or pull request where the decision
applies.

- Small fixes, documentation and tests can go straight to a pull request.
- Large changes, such as a new feature, a public interface change or a
  restructuring, start with an issue or a discussion so the problem, approach
  and scope can be agreed before implementation.
- Work that falls outside the project's scope is declined, with a reason, in the
  issue or pull request.

## Triage

The maintainers alternate triage weekly. The maintainer on triage aims to give a
first response within three business days: a request for a reproduction, a scope
question, an acceptance or a reasoned decline.

Issues use these labels:

| Label              | Meaning                                                        |
| ------------------ | -------------------------------------------------------------- |
| `bug`              | Something does not work as documented.                         |
| `feature`          | A request for new behavior.                                    |
| `docs`             | A documentation problem or gap.                                |
| `question`         | A usage question; most belong in Discussions Q&A.              |
| `triage`           | Not yet reviewed by the maintainer on triage.                  |
| `needs-repro`      | Waiting for a reproduction from the reporter.                  |
| `accepted`         | Confirmed and in scope; ready for work.                        |
| `wontfix`          | Out of scope or declined, with the reason in the issue.        |
| `area:cli`         | The `malm` CLI and its Skills.                                 |
| `area:api`         | The API server.                                                |
| `area:controller`  | The controller that schedules and runs trials.                 |
| `area:docs`        | The documentation site and READMEs.                            |
| `area:self-host`   | Running Malm on your own machine or cluster.                   |
| `good first issue` | A small, well-scoped issue suitable for a first contribution.  |
| `help wanted`      | Accepted work where outside help is welcome.                   |

The issue forms add `triage` to every new issue. Labels prefixed `autorelease:`
belong to the release tooling.

Security reports do not go through issue triage. Follow [SECURITY.md](SECURITY.md)
instead.

There is no stale bot. An issue stays open until a maintainer or the reporter
closes it, so silence never means a report was dropped.

## Becoming a maintainer

New maintainers join by invitation, after sustained contributions: a track
record of reviewed pull requests, helpful issue and discussion participation,
and sound judgement about scope. Maintainers discuss the invitation between
themselves, confirm it with the person, and update this document when it takes
effect.

## Changes to this document

Changes to this document need approval from the maintainers and are made through
a pull request like any other change.
