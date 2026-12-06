import { parseJson } from '@malm/contracts';
import { expect, test } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageJudgeEvidence } from '../evidence/review/package-evidence.ts';
import { createJudgeFixture } from './review.fixture.ts';

test('snapshot inventory preserves capture gaps, sanitizes path metadata and refuses debrief aliases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-evidence-'));
  try {
    const fixture = await createJudgeFixture(join(root, 'home'));
    const trialId = 'scenario-0-coding-agent-0-repeat-1';
    const task = join(fixture.directory, 'evidence/harbor/invoice-case-0/steps/task');
    await writeFile(join(task, 'agent/dump-known-secret.txt'), 'known-secret');
    await writeFile(join(task, 'agent/auth.json'), '{"refresh_token":"known-secret"}');
    await writeFile(join(task, 'agent/key.json'), '{"known-secret":"harmless"}');
    await writeFile(join(task, 'agent/malformed.jsonl'), '{"event":"start"}\nline-one\nline-two\n');
    await writeFile(join(task, 'agent/escaped.jsonl'), '{"message":"known\\u002dsecret"}\n');
    await writeFile(
      join(task, 'agent/native.jsonl'),
      [
        JSON.stringify({
          event: 'tool_result',
          access_token: 'known-secret',
          result: { invoice: 'I1' },
        }),
        '',
        JSON.stringify({ event: 'message', password: 'another-secret', message: 'Invoice I1' }),
        '',
      ].join('\n'),
    );
    const pointer = '/steps/1/observation/results/0/content/invoices/0';
    await writeFile(
      join(task, 'agent/locators.json'),
      JSON.stringify({
        pointer,
        access_token: 'known-secret',
        meaning: 'An API token value is required.',
        diagnostic: '--token local-temporary-value',
      }),
    );
    await writeFile(join(task, 'artifacts/oversized.bin'), '');
    await truncate(join(task, 'artifacts/oversized.bin'), 64 * 1024 * 1024 + 1);
    await rm(join(task, 'agent/trajectory.json'));
    await rm(join(task, 'artifacts/manifest.json'));
    const snapshot = await packageJudgeEvidence({
      runDirectory: fixture.directory,
      snapshotDirectory: join(root, 'snapshot'),
      trialId,
      secrets: ['known-secret', 'line-one\nline-two'],
    });
    const manifestText = await readFile(join(snapshot.directory, 'manifest.json'), 'utf8');
    const timelineText = await readFile(join(snapshot.directory, 'timeline.jsonl'), 'utf8');
    expect(timelineText.trimEnd().split('\n').map(parseJson)).toStrictEqual(
      snapshot.manifest.sources,
    );
    expect({
      task: parseJson(await readFile(join(snapshot.directory, 'task.json'), 'utf8')),
      original: snapshot.manifest.sources[0]?.original,
    }).toStrictEqual({
      task: fixture.run.config.scenarios[0],
      original: { path: 'execution.json', pointer: '/config/scenarios/0' },
    });
    expect({
      manifestLeak: manifestText.includes('known-secret'),
      indexLeak: timelineText.includes('known-secret'),
      gaps: snapshot.manifest.sources
        .filter((source) => source.status === 'unavailable')
        .map((source) => source.role)
        .sort(),
    }).toStrictEqual({
      manifestLeak: false,
      indexLeak: false,
      gaps: ['artifact', 'collection', 'native', 'native', 'native', 'trajectory'],
    });
    const redactedSource = snapshot.manifest.sources.find((source) =>
      source.original.path.includes('dump-'),
    );
    const locators = snapshot.manifest.sources.find((source) =>
      source.original.path.endsWith('/locators.json'),
    );
    const native = snapshot.manifest.sources.find((source) =>
      source.original.path.endsWith('/native.jsonl'),
    );
    const escaped = snapshot.manifest.sources.find((source) =>
      source.original.path.endsWith('/escaped.jsonl'),
    );
    expect.assert(escaped?.status === 'available');
    expect({
      body: parseJson(await readFile(join(snapshot.directory, escaped.path), 'utf8')),
      redacted: escaped.redacted,
    }).toStrictEqual({ body: { message: '[REDACTED]' }, redacted: true });
    expect.assert(native?.status === 'available');
    expect(
      (await readFile(join(snapshot.directory, native.path), 'utf8'))
        .split('\n')
        .map((line) => (line ? parseJson(line) : line)),
    ).toStrictEqual([
      {
        event: 'tool_result',
        access_token: '[REDACTED]',
        result: { invoice: 'I1' },
      },
      '',
      { event: 'message', password: '[REDACTED]', message: 'Invoice I1' },
      '',
    ]);
    expect.assert(locators?.status === 'available');
    expect(
      parseJson(await readFile(join(snapshot.directory, locators.path), 'utf8')),
    ).toStrictEqual({
      pointer,
      access_token: '[REDACTED]',
      meaning: 'An API token value is required.',
      diagnostic: '[REDACTED]',
    });
    expect.assert(redactedSource?.status === 'available');
    expect(
      (await readFile(join(snapshot.directory, redactedSource.path), 'utf8')).includes(
        'known-secret',
      ),
    ).toStrictEqual(false);

    await rm(task, { recursive: true });
    await symlink(
      join(fixture.directory, 'evidence/harbor/invoice-case-0/steps/debrief'),
      task,
      'dir',
    );
    const alias = await packageJudgeEvidence({
      runDirectory: fixture.directory,
      snapshotDirectory: join(root, 'alias'),
      trialId,
      secrets: [],
    });
    expect(
      alias.manifest.sources
        .filter((source) => source.status === 'available')
        .map((source) => source.role),
    ).toStrictEqual(['task']);
    expect((await readdir(join(alias.directory, 'sources'))).length).toStrictEqual(0);

    const existing = join(root, 'existing');
    await mkdir(existing);
    await writeFile(join(existing, 'keep'), 'original snapshot');
    await expect(
      packageJudgeEvidence({
        runDirectory: fixture.directory,
        snapshotDirectory: existing,
        trialId,
        secrets: [],
      }),
    ).rejects.toSatisfy(() => true);
    expect(await readFile(join(existing, 'keep'), 'utf8')).toStrictEqual('original snapshot');
    expect((await readdir(root)).some((name) => name.endsWith('.pending'))).toStrictEqual(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
