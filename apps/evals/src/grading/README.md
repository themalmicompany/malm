# How interface requirements are graded

The grader checks the `requirements` in `eval.json` against saved task evidence. It does not
decide whether the agent's whole answer is right, and a requirement can be stricter than intended.
CLI requirements match invocations; MCP and native-tool requirements match tool calls. Debrief
statements never count as proof. Field reference: [eval.json](../../../../docs/site/reference/eval-json.mdx).

Run the tests with `pnpm test apps/evals/src/grading`. The entry point is
[`grade-trial.ts`](grade-trial.ts).

## Verdicts

Each matching call is checked on its own; one call must meet every expectation. The grader never
combines one call's output with another call's exit code.

| Recorded evidence                                          | Verdict      |
| ---------------------------------------------------------- | ------------ |
| At least one matching call meets every expectation         | Pass         |
| Complete coverage, every matching call fails or none match | Fail         |
| No passing call, and missing evidence could change that    | Ungradable |
| The grading code throws                                    | Error        |

A failed attempt followed by a successful retry passes; both count toward call budgets. An
`interface-call-count` above `expect.max_calls` fails even with partial coverage; at or below it
passes only with complete coverage. `call_coverage` covers only the evidence source's scope (for
the CLI, retained [recorder](../evidence/cli-recorder/README.md) invocations), not every process
in the container.

## Matching

- CLI: `match.any_of` lists literal command prefixes with optional required flags or values;
  `--opt value` and `--opt=value` both match. No aliases are guessed, so list every valid form.
  The code is in [`cli/`](cli/).
- MCP: `match.tool`, optional `match.arguments` (call inputs) and, for plugins, `match.server`.
  `expect.success`, `expect.output_contains` and `expect.fields` check the result. Text output
  never satisfies a JSON field check. The code is in [`mcp/`](mcp/).
- `kind: "native-tool"` matches OpenCode custom tools with the same fields, without `match.server`.
- A field can reference an earlier requirement with
  `matches: { requirement_id, source, field }`. That requirement must select exactly one call.

Keep candidate-specific names and flags in the config, never in the grader.

## Call sequences

```json
{ "id": "onboarding", "kind": "call-sequence", "steps": ["init", "setup", "execute", "results"] }
```

`steps` lists at least two distinct CLI, MCP or native-tool requirement IDs from the same
scenario. The sequence passes when one successful call per step completes before the next starts;
unrelated calls and retries may come between. It fails only with complete coverage and enough
ordering evidence, and is otherwise ungradable. Ordering follows the
[ordering contract](../evidence/README.md#ordering-contract); CLI-to-MCP steps are usually
ungradable because their clocks are separate. The code is in [`sequence/`](sequence/).

## Independent reviews and agent feedback

Scenarios may add `expectations` next to `requirements`. Executions use
`independent-v1`: a separate reviewer reviews each expectation against a frozen trial snapshot. Missing or pending
reviews cannot pass, and reviewer errors never fall back to self-review. Agent feedback holds only
`interface_usage`, `friction` and `helpful`; it never changes the grade. The code is in
[`independent/`](independent/).

## Trial results and pass rate

A trial is Failed if any requirement fails, else Error, Not graded or Ungradable, and Passed only
when every requirement passes. Pass rate = passed / (passed + failed) trials; coverage =
(passed + failed) / all scheduled trials. A saved execution keeps the configuration it ran with;
offline regrading writes a new grade revision.
