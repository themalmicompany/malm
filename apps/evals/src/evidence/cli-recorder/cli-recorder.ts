#!/usr/bin/env node
// Plain executable script: the integration test runs this source directly under
// Node, and the runtime bundles it as cli-recorder.mjs. Keep it free of types.
import { spawn } from 'node:child_process';
import { v4 as randomUUID } from 'uuid';
import { mkdirSync, writeFileSync, renameSync, openSync, writeSync, closeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Each task/debrief has its own Harbor agent-log directory. No environment values are saved.
const invoked = process.argv[1];
const executable = join(dirname(invoked), `.malm-real-${basename(invoked)}`);
const directory = '/logs/agent/cli-invocations';
const id = randomUUID();
const monotonicTime = () => Number(process.hrtime.bigint() / 1_000_000n);
const record = {
  id,
  command: [basename(invoked), ...process.argv.slice(2)],
  cwd: process.cwd(),
  started_at: new Date().toISOString(),
  ordering: { started: monotonicTime(), completed: null },
  pid: null,
  finished_at: null,
  exit_code: null,
  signal: null,
  error: null,
};
// Recording is evidence, not a precondition: an unavailable log directory must
// still run the evaluated command and preserve its exit status.
let recording = true;
const save = () => {
  if (!recording) {
    return;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, `${id}.tmp`), JSON.stringify(record), { mode: 0o600 });
    renameSync(join(directory, `${id}.tmp`), join(directory, `${id}.json`));
  } catch {
    recording = false;
  }
};
save();
const openSink = (name) => {
  if (!recording) {
    return undefined;
  }
  try {
    return openSync(join(directory, `${id}.${name}`), 'wx', 0o600);
  } catch {
    recording = false;
    return undefined;
  }
};
const stdoutFile = openSink('stdout');
const stderrFile = openSink('stderr');
const child = spawn(executable, process.argv.slice(2), {
  argv0: basename(invoked),
  stdio: ['inherit', 'pipe', 'pipe'],
  detached: true,
});
child.on('spawn', () => {
  record.pid = child.pid;
  save();
});
const forward = (signal) => {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') {
        throw error;
      }
    }
  }
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGPIPE']) {
  process.on(signal, () => forward(signal));
}
// Tee bytes without changing the child's stdout/stderr distinction; respect downstream backpressure.
const tee = (source, destination, file) => {
  if (!source) {
    return;
  }
  let destinationClosed = false;
  source.on('data', (bytes) => {
    if (file !== undefined) {
      try {
        writeSync(file, bytes);
      } catch {
        recording = false;
      }
    }
    if (!destinationClosed && !destination.write(bytes)) {
      source.pause();
    }
  });
  destination.on('drain', () => source.resume());
  destination.on('error', (error) => {
    if (error.code === 'EPIPE') {
      destinationClosed = true;
      forward('SIGPIPE');
      source.resume();
    } else {
      throw error;
    }
  });
};
tee(child.stdout, process.stdout, stdoutFile);
tee(child.stderr, process.stderr, stderrFile);
child.on('error', (error) => {
  record.error = error.message;
});
child.on('close', (code, signal) => {
  if (stdoutFile !== undefined) {
    closeSync(stdoutFile);
  }
  if (stderrFile !== undefined) {
    closeSync(stderrFile);
  }
  record.finished_at = new Date().toISOString();
  record.ordering.completed = monotonicTime();
  record.exit_code = code;
  record.signal = signal;
  save();
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code ?? 127;
  }
});
