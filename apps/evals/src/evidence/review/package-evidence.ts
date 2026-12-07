import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { parseJson } from '@malm/contracts';
import { judgeEvidenceManifestSchema, type JudgeEvidenceSource } from '@malm/eval-contracts';
import { readRunRecord } from '../../storage/execution-storage.ts';
import { readTrialRecords } from '../../storage/trial-storage.ts';
import { resolveEvidencePath } from '../utils/read-evidence-file.ts';
import { harborEvidenceLayout } from '../harbor/evidence-layout.ts';
import { createDiagnosticRedactor } from '../utils/diagnostic-redactor.ts';
import { artifactCaptureGaps } from './artifact-capture.ts';
import type { ReviewEvidenceInput } from './review-evidence.schema.ts';
import { readScenarioHandoff } from './read-scenario-handoff.ts';

export const evidenceDigest = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex');

export const credentialFile =
  /^(?:auth|credentials|secrets)\.json$|^\.env(?:\.|$)|\.(?:pem|key|p12)$/iu;
const binaryNative = /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/iu;
const sensitiveKey =
  /(?:token|password|secret|api.*key|credential|private.*key|[_-]pat)$|^(?:authorization|cookie|pat)$/iu;

/** Freeze task-only saved sources; unavailable exports remain explicit rather than reconstructed. */
export const packageJudgeEvidence = async (input: ReviewEvidenceInput) => {
  const execution = await readRunRecord(input.runDirectory);
  const trial = (await readTrialRecords(input.runDirectory)).find(
    (item) => item.trial_id === input.trialId,
  );
  const handoff = await readScenarioHandoff(input, execution.execution_id, trial);
  if (
    !trial ||
    (!handoff &&
      (execution.status === 'running' || trial.status === 'running' || trial.status === 'queued'))
  ) {
    throw new Error('Review evidence requires a recorded trial from a finalized execution.');
  }
  const scenario = execution.config.scenarios.find((item) => item.id === trial.scenario_id);
  if (!scenario) {
    throw new Error('The original saved scenario is missing.');
  }
  const temporary = `${input.snapshotDirectory}.${randomUUID()}.pending`;
  await mkdir(join(temporary, 'sources'), { recursive: true, mode: 0o700 });
  const sources: JudgeEvidenceSource[] = [];
  const limitations = [
    ...(handoff?.gaps ?? []),
    'This snapshot accounts for retained sources, not unrecorded actions, provider-private reasoning or uncaptured remote state.',
    'Task-authored records are evidence; their authenticity before collection is not established by snapshot hashes.',
    'timeline.jsonl is a source catalog; event chronology must be read from the retained source bodies.',
    'File capture covers declared task locations. Files outside the task working directory and explicit file-check paths may not be retained; a missing export is not proof of file absence.',
  ];
  const redact = createDiagnosticRedactor(input.secrets, 'evidence');
  const redactValue = createDiagnosticRedactor(input.secrets, 'structured');
  const root = await resolveEvidencePath(input.runDirectory, '.');
  const visited = new Set<string>();
  let totalBytes = 0;
  const unavailable = (path: string, role: JudgeEvidenceSource['role'], reason: string) => {
    sources.push({
      source_id: `source-${String(sources.length)}`,
      original: { path: redact(path) },
      role,
      status: 'unavailable',
      reason,
    });
  };
  const save = async (
    path: string,
    role: JudgeEvidenceSource['role'],
    data: Buffer,
    original: JudgeEvidenceSource['original'] = { path },
  ) => {
    if (data.length > 64 * 1024 * 1024 || totalBytes + data.length > 512 * 1024 * 1024) {
      unavailable(
        path,
        role,
        'Evidence storage budget exceeded; the body was not truncated or copied.',
      );
      return;
    }
    const decoded = data.toString('utf8');
    const binary = decoded.includes('\0') || !Buffer.from(decoded).equals(data);
    const sourceId =
      role === 'task'
        ? 'task.json'
        : `source-${String(sources.length)}${binary ? '.bin' : extname(path) || '.txt'}`;
    if (binary && input.secrets.some((secret) => secret && data.includes(Buffer.from(secret)))) {
      unavailable(
        path,
        role,
        'Binary source contains a known secret and cannot be safely redacted.',
      );
      return;
    }
    let body = binary ? data : Buffer.from(redact(decoded));
    let redacted = !['.json', '.jsonl'].includes(extname(path)) && !body.equals(data);
    const sanitization = { unsafeKey: false };
    const sanitizeJson = (text: string, space?: number): string => {
      try {
        return JSON.stringify(
          parseJson(text),
          (key, value: string | number | boolean | null | object) => {
            sanitization.unsafeKey ||= redact(key) !== key;
            if (sensitiveKey.test(key)) {
              redacted ||= value !== '[REDACTED]';
              return '[REDACTED]';
            }
            const sanitized =
              typeof value === 'string' ? parseJson(redactValue(JSON.stringify(value))) : value;
            redacted ||= sanitized !== value;
            return sanitized;
          },
          space,
        );
      } catch {
        // Preserve malformed text; validation gaps belong to the manifest, not invented data.
        const sanitized = redact(text);
        redacted ||= sanitized !== text;
        return sanitized;
      }
    };
    if (!binary && extname(path) === '.json') {
      body = Buffer.from(sanitizeJson(decoded, 2));
    } else if (!binary && extname(path) === '.jsonl') {
      body = Buffer.from(
        decoded
          .split('\n')
          .map((line) => (line.trim() ? sanitizeJson(line) : line))
          .join('\n'),
      );
    }
    if (sanitization.unsafeKey) {
      unavailable(path, role, 'Credential-bearing JSON keys cannot be safely copied or renamed.');
      return;
    }
    if (
      input.secrets.some(
        (secret) =>
          secret &&
          [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)].some((value) =>
            body.includes(Buffer.from(value)),
          ),
      )
    ) {
      unavailable(
        path,
        role,
        'Known credential material remains after sanitization; body excluded.',
      );
      return;
    }
    const format = binary
      ? 'binary'
      : extname(path) === '.json'
        ? 'json'
        : extname(path) === '.jsonl'
          ? 'jsonl'
          : 'text';
    if (body.length > 64 * 1024 * 1024 || totalBytes + body.length > 512 * 1024 * 1024) {
      unavailable(
        path,
        role,
        'Sanitized evidence exceeds the storage budget; no partial body was copied.',
      );
      return;
    }
    const destination = role === 'task' ? sourceId : join('sources', sourceId);
    await writeFile(join(temporary, destination), body, { mode: 0o600, flag: 'wx' });
    totalBytes += body.length;
    sources.push({
      source_id: sourceId,
      original: { ...original, path: redact(original.path) },
      role,
      status: 'available',
      path: destination,
      format,
      bytes: body.length,
      sha256: evidenceDigest(body),
      original_sha256: evidenceDigest(data),
      redacted,
    });
  };
  const visit = async (path: string, role: JudgeEvidenceSource['role']): Promise<void> => {
    if (visited.has(path)) {
      return;
    }
    visited.add(path);
    if (sources.length >= 10000) {
      throw new Error(
        'Evidence source count exceeds the supported snapshot budget; no partial snapshot was published.',
      );
    }
    let target: string;
    let metadata: Awaited<ReturnType<typeof lstat>>;
    try {
      target = await resolveEvidencePath(root, path);
      metadata = await lstat(join(root, path));
      if (metadata.isSymbolicLink() || target !== resolve(root, path)) {
        unavailable(path, role, 'Symbolic-link evidence is not copied.');
        return;
      }
    } catch {
      unavailable(
        path,
        role,
        'The retained source is missing, inaccessible or outside this execution.',
      );
      return;
    }
    if (credentialFile.test(basename(path)) || (role === 'native' && binaryNative.test(path))) {
      unavailable(
        path,
        role,
        'Credential file or unsupported credential-bearing native database excluded.',
      );
    } else if (metadata.isDirectory()) {
      const children = await readdir(target);
      if (!children.length) {
        unavailable(path, role, 'The retained directory is empty.');
      }
      for (const child of children.sort()) {
        await visit(
          join(path, child),
          role === 'native' && child === 'cli-invocations' ? 'recorder' : role,
        );
      }
    } else if (!metadata.isFile()) {
      unavailable(path, role, 'Unsupported evidence file type.');
    } else if (metadata.size > 64 * 1024 * 1024 || totalBytes + metadata.size > 512 * 1024 * 1024) {
      unavailable(
        path,
        role,
        'Evidence storage budget exceeded; the body was not truncated or copied.',
      );
    } else {
      const body = await readFile(target).catch(() => null);
      if (body === null) {
        unavailable(path, role, 'The retained source could not be read.');
        return;
      }
      await save(path, role, body);
    }
  };
  try {
    await save('task.json', 'task', Buffer.from(JSON.stringify(scenario, null, 2)), {
      path: 'execution.json',
      pointer: `/config/scenarios/${String(execution.config.scenarios.indexOf(scenario))}`,
    });
    if (sources[0]?.status !== 'available') {
      throw new Error(
        'The original task could not be packaged within the supported evidence budget.',
      );
    }
    if (trial.harbor_directory) {
      const harbor = relative(input.runDirectory, trial.harbor_directory);
      if (handoff) {
        await visit(handoff.path, 'collection');
      }
      await visit(join(harbor, harborEvidenceLayout.taskTrajectory), 'trajectory');
      const artifactManifest = join(harbor, harborEvidenceLayout.taskArtifacts);
      await visit(artifactManifest, 'collection');
      const collectionSource = sources.find(
        (source) => source.original.path === redact(artifactManifest),
      );
      if (collectionSource?.status === 'available') {
        limitations.push(
          ...(await artifactCaptureGaps(join(temporary, collectionSource.path), redact)),
        );
      }
      await visit(join(harbor, harborEvidenceLayout.taskAgentDirectory), 'native');
      await visit(join(harbor, 'steps/task/artifacts'), 'artifact');
    } else {
      unavailable('harbor/task', 'trajectory', 'No runtime evidence directory was retained.');
    }
    if (scenario.preparation) {
      await visit(join('evidence/preparation', scenario.id), 'preparation');
    }
    const manifest = judgeEvidenceManifestSchema.parse({
      version: 2,
      execution_id: execution.execution_id,
      trial_id: trial.trial_id,
      sources,
      limitations,
    });
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(join(temporary, 'manifest.json'), serialized, { mode: 0o600 });
    await writeFile(
      join(temporary, 'timeline.jsonl'),
      sources.map((source) => JSON.stringify(source)).join('\n') + '\n',
      { mode: 0o600 },
    );
    await rename(temporary, input.snapshotDirectory);
    return { manifest, sha256: evidenceDigest(serialized), directory: input.snapshotDirectory };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
};
