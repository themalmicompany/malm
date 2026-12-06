# CLI recorder

The CLI recorder tells Malm which commands of the evaluated CLI actually ran and what each
returned. One shell call such as `example list --json || example projects` can run several
commands, and its combined result cannot say which one produced the output.

For a CLI evaluation, Malm adds a layer to the prepared image. It moves the real executable to a
private name and puts the recorder at the original `PATH` location. The recorder starts the real
CLI with the same arguments, directory, environment and stdin, forwards output and signals, and
saves a copy.

Each invocation writes three files under `/logs/agent/cli-invocations/`:

- `<id>.json`: arguments, directory, timestamps, process ID, monotonic start and end positions,
  exit code, signal and launch error;
- `<id>.stdout` and `<id>.stderr`: the command's output streams.

A record without completion data means the call was interrupted; it never implies success. When
recorder evidence exists, it is the source for CLI observations and call counts. Otherwise Malm
falls back to the more conservative [shell reader](../README.md). The reader is
[`read-cli-invocations.ts`](read-cli-invocations.ts); verdict rules are in the
[grading guide](../../grading/README.md).

Limits:

- Only non-interactive commands are supported; stdout and stderr go through pipes, not a terminal.
- It is not a tamper-proof audit. A process can call the hidden binary directly, and a deleted
  record cannot be detected.
- The files are readable inside the agent environment and can contain sensitive output. No
  environment snapshot is saved.

Run the recorder tests with `pnpm test apps/evals/src/grading/sequence apps/evals/src/preparation/runtime`.
The Docker test in `grading/sequence/cli-recorder.test.ts` runs only when
`MALM_CLI_RECORDER_TEST_IMAGE` names the prepared eval runtime image.
