import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';

// Codex starts MCP servers after the thread does. Bound discovery and shutdown so a
// missing server, silent child or non-JSON line fails the trial instead of hanging it.
const discoveryTimeoutMs = 60_000;
const stopGraceMs = 5_000;
// Startup and RPC payloads are untrusted free text. Save a generic explanation plus
// recognized transport tokens or a structured code, never the payload itself.
const transportFailure =
  /\b(?:401 Unauthorized|403 Forbidden|404 Not Found|429 Too Many Requests|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND)\b/iu;
const describeFailure = (fallback, error) => {
  const text = typeof error === 'string' ? error : error?.message;
  const token =
    typeof text === 'string' ? text.match(transportFailure)?.[0].toUpperCase() : undefined;
  const code = Number.isInteger(error?.code) ? `code ${String(error.code)}` : undefined;
  const details = [token, code].filter(Boolean);
  return details.length ? `${fallback} (${details.join(', ')}).` : `${fallback}.`;
};

// Do not detach: Harbor's command timeout must reap this child and any servers it starts.
const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let id = 0;
let failure;
const stderr = new Set<string>();

const fail = (error) => {
  failure ??= error;
  for (const { reject } of pending.values()) {
    reject(failure);
  }
  pending.clear();
};

const diagnostics = createInterface({ input: child.stderr });
diagnostics.on('line', (line) => {
  // Keep only recognizable transport failures, never raw child output or URLs.
  const known = line.match(transportFailure);
  if (known && stderr.size < 12) {
    stderr.add(known[0].toUpperCase());
  }
});

const closed = new Promise<void>((resolve) => {
  child.once('close', () => resolve());
  child.once('error', () => resolve());
});
const stopChild = async () => {
  child.kill('SIGTERM');
  let escalation;
  let expiry;
  try {
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        escalation = setTimeout(() => child.kill('SIGKILL'), stopGraceMs);
        expiry = setTimeout(() => {
          reject(new Error('Could not confirm Codex app-server shutdown.'));
        }, 2 * stopGraceMs);
      }),
    ]);
  } finally {
    clearTimeout(escalation);
    clearTimeout(expiry);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
};
let shutdown;
let stopping = false;
const stop = () => {
  if (!shutdown) {
    stopping = true;
    shutdown = stopChild();
  }
  return shutdown;
};
const interrupt = () => {
  fail(new Error('Codex MCP readiness was interrupted.'));
};
// Keep both handlers installed until the bounded shutdown finishes so a repeated
// interrupt cannot terminate the trial before its failure evidence is saved.
process.on('SIGTERM', interrupt);
process.on('SIGINT', interrupt);

const request = (method, params) =>
  new Promise((resolve, reject) => {
    if (failure) {
      return reject(failure);
    }
    const key = ++id;
    pending.set(key, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id: key, method, params })}\n`);
  });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    fail(new Error('Codex emitted a non-JSON readiness line.'));
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    fail(new Error('Codex emitted an invalid readiness message.'));
    return;
  }
  if (message.method === 'mcpServer/startupStatus/updated' && message.params?.status === 'failed') {
    // Report the failure immediately, including after the final status reply, so a
    // late startup error cannot leave a ready trial behind.
    fail(new Error(describeFailure('Codex MCP server startup failed', message.params.error)));
    return;
  }
  if (message.error) {
    const error = new Error(describeFailure('Codex MCP readiness request failed', message.error));
    const waiting = pending.get(message.id);
    if (waiting) {
      pending.delete(message.id);
      waiting.reject(error);
    } else {
      // An error without a waiting request, including one after the final reply,
      // invalidates readiness instead of being ignored.
      fail(error);
    }
    return;
  }
  const waiting = pending.get(message.id);
  if (!waiting) {
    return;
  }
  pending.delete(message.id);
  waiting.resolve(message.result);
});
child.on('error', () => {
  fail(new Error('Could not start Codex MCP readiness.'));
});
child.stdin.on('error', () => {
  fail(new Error('Codex MCP readiness input closed.'));
});
child.on('close', (code, signal) => {
  if (!stopping || (code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL')) {
    fail(new Error(`Codex exited during MCP readiness (${signal ?? code ?? 'unknown'}).`));
  }
});
const discoveryTimeout = new Error(
  `Codex MCP tool discovery did not complete within ${discoveryTimeoutMs / 1000} seconds.`,
);
const deadline = setTimeout(() => fail(discoveryTimeout), discoveryTimeoutMs);
try {
  await request('initialize', { clientInfo: { name: 'malm-readiness', version: '1' } });
  const configured = await request('mcpServerStatus/list', {});
  if (!configured.data.length) {
    throw new Error('Codex has no configured MCP servers.');
  }
  await request('thread/start', { ephemeral: true });
  let servers;
  for (;;) {
    servers = (await request('mcpServerStatus/list', {})).data;
    if (
      configured.data.every(({ name }) =>
        servers.some((server) => server.name === name && Object.keys(server.tools).length),
      )
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // Stop before the deadline: shutdown is already bounded and must not be mistaken
  // for a discovery timeout. Any late app-server error still blocks a ready result.
  clearTimeout(deadline);
  if (failure) {
    throw failure;
  }
  await stop();
  if (failure) {
    throw failure;
  }
  const result = {
    status: 'ready',
    servers: servers.map(({ name, tools }) => ({ name, tools: Object.keys(tools).sort() })),
  };
  await writeFile('/logs/agent/codex-mcp-readiness.json', `${JSON.stringify(result)}\n`);
  console.log(
    `Codex MCP readiness passed: ${result.servers.map(({ name, tools }) => `${name} (${tools.length} tools)`).join(', ')}`,
  );
} catch (error) {
  const stopError = await stop().catch((cause) => cause);
  const reasons = [error.message];
  if (stopError && stopError !== error) {
    reasons.push(stopError.message);
  }
  let reason = [...reasons, ...stderr].join(' ');
  for (const [name, value] of Object.entries(process.env)) {
    if (value && /key|token|password|secret/i.test(name)) {
      reason = reason.split(value).join('[redacted]');
    }
  }
  error.message = reason;
  await writeFile(
    '/logs/agent/codex-mcp-readiness.json',
    `${JSON.stringify({ status: 'failed', reason })}\n`,
  );
  throw new Error(
    'Codex MCP tool discovery failed before the task. Check the server command, connection and forwarded environment variable names.',
    { cause: error },
  );
} finally {
  clearTimeout(deadline);
  process.removeListener('SIGTERM', interrupt);
  process.removeListener('SIGINT', interrupt);
  lines.close();
  diagnostics.close();
}
