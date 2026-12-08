import { chmod, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { controllerComputeWorkspace } from '@malm/eval-contracts';
import { CaptureError } from './capture.schema.ts';
import { collectTrialCheckpoint } from './collect.ts';
import {
  attemptFixture,
  hash,
  json,
  otherTrialId,
  recordPath,
  removeFixture,
  runRecord,
  scope,
  selected,
  spoolContents,
  thirdTrialId,
  trialId,
  trialRecord,
} from './collect.fixture.ts';

const roots: string[] = [];
const fixture = async (...args: Parameters<typeof attemptFixture>) => {
  const attempt = await attemptFixture(...args);
  roots.push(attempt.root);
  return attempt;
};
const failure = (...args: ConstructorParameters<typeof CaptureError>) => new CaptureError(...args);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeFixture));
});

// The collector anchors every lookup in /proc/self/fd, so it runs only on Linux (CI Quality).
describe.skipIf(process.platform !== 'linux')('trial checkpoint collection', () => {
  test('a failed attempt publishes its record, failure cause and sealed manifest', async () => {
    const attempt = await fixture();
    const record = json(trialRecord());
    await attempt.write(recordPath, record);
    const captured = await collectTrialCheckpoint(attempt.collection);
    const manifest = {
      ...attempt.collection.identity,
      attempts: [
        {
          trial_id: trialId,
          attempt: 1,
          status: 'failed',
          record: recordPath,
          grade: null,
          failure: {
            code: 'TRIAL_EXECUTION_FAILED',
            message: 'The runtime recorded an execution exception.',
            next: 'Inspect the retained task evidence for this trial, then retry the execution if its outcome is still needed.',
          },
          recovery: { status: 'not_started', envelope: null, missing: [] },
        },
      ],
      files: [
        {
          path: 'execution.json',
          bytes: json(attempt.execution).length,
          sha256: hash(attempt.execution),
        },
        { path: recordPath, bytes: record.length, sha256: hash(trialRecord()) },
      ],
    };
    expect(captured).toStrictEqual({
      directory: attempt.spool,
      manifest,
      sha256: hash(manifest),
      raw_diagnostics: 'included_when_available',
    });
    expect(await spoolContents(attempt.spool)).toStrictEqual({
      'manifest.json': json(manifest).toString('utf8'),
      'files/execution.json': json(attempt.execution).toString('utf8'),
      [`files/${recordPath}`]: record.toString('utf8'),
    });
  });

  test('a second collection never replaces the published spool', async () => {
    const attempt = await fixture();
    await attempt.write(recordPath, json(trialRecord()));
    await collectTrialCheckpoint(attempt.collection);
    const published = await spoolContents(attempt.spool);
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'publish'),
    );
    expect(await spoolContents(attempt.spool)).toStrictEqual(published);
  });

  test.each([
    ['controller directory', { controller_directory: '/var/lib/elsewhere' }],
    ['run directory', { directory: '/var/lib/malm-controller/runtime/run' }],
    ['spool directory', { spool_directory: '/var/lib/malm-controller/spool' }],
    ['compute workspace', { compute_workspace: true as const }],
  ])('a mismatched %s is outside the attempt scope', async (_name, change) => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({ ...attempt.collection, ...change }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'invocation'));
  });

  test('a compute capture outside the compute workspace is refused', async () => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        compute_workspace: true,
        controller_directory: controllerComputeWorkspace,
        directory: join(controllerComputeWorkspace, 'elsewhere'),
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'invocation'));
  });

  test('a runtime group that does not contain the owned attempt is refused', async () => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        runtime_group: [{ ...scope(otherTrialId) }, { ...scope(thirdTrialId) }],
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'invocation'));
  });

  test('an invocation that fails its schema is incomplete', async () => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({ ...attempt.collection, selected_trials: [] }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_INCOMPLETE', 'invocation'));
  });

  test('an ephemeral secret that is not a known secret is refused', async () => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({ ...attempt.collection, ephemeral_secrets: ['not-known'] }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'execution'));
  });

  test('a missing execution record is incomplete', async () => {
    const attempt = await fixture();
    await rm(join(attempt.directory, 'execution.json'));
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'execution'),
    );
  });

  test.each([
    ['config', { config_sha256: 'e'.repeat(64) }, {}],
    ['completion', { status: 'completed' as const }, {}],
    ['selection', {}, { selected_trial_ids: [otherTrialId] }],
  ])('an execution record with a different %s is refused', async (_name, identity, record) => {
    const attempt = await fixture();
    await attempt.write('execution.json', json(runRecord(record)));
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        identity: { ...attempt.collection.identity, ...identity },
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'execution'));
  });

  test('a selection that differs from the frozen matrix is refused', async () => {
    const attempt = await fixture();
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        selected_trials: [{ ...selected, repetition: 2 }],
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'execution'));
  });

  test('known redaction values mark the checkpoint checked and list ephemeral ones', async () => {
    const attempt = await fixture();
    const [durable, ephemeral] = ['durable-secret-value', 'ephemeral-secret-value'];
    await attempt.write(
      'execution.json',
      json(
        runRecord({ redaction_sha256: [sha256(ephemeral), sha256(durable), sha256(ephemeral)] }),
      ),
    );
    await attempt.write(recordPath, json(trialRecord()));
    const captured = await collectTrialCheckpoint({
      ...attempt.collection,
      secrets: [durable, ephemeral],
      ephemeral_secrets: [ephemeral],
    });
    expect({
      raw: captured.raw_diagnostics,
      checked: captured.manifest.redaction_checked,
      ephemeral: captured.manifest.ephemeral_redaction_sha256,
    }).toStrictEqual({
      raw: 'included_when_available',
      checked: true,
      ephemeral: [sha256(ephemeral)],
    });
  });

  test('an unknown redaction value omits raw diagnostics and the redaction claim', async () => {
    const attempt = await fixture();
    await attempt.write('execution.json', json(runRecord({ redaction_sha256: ['f'.repeat(64)] })));
    await attempt.write(recordPath, json(trialRecord()));
    const captured = await collectTrialCheckpoint(attempt.collection);
    expect({
      raw: captured.raw_diagnostics,
      checked: captured.manifest.redaction_checked,
      ephemeral: captured.manifest.ephemeral_redaction_sha256,
    }).toStrictEqual({
      raw: 'omitted_missing_redaction_values',
      checked: undefined,
      ephemeral: undefined,
    });
  });

  test('a spool parent other users can read is refused at publish', async () => {
    const attempt = await fixture();
    await attempt.write(recordPath, json(trialRecord()));
    await chmod(join(attempt.spool, '..'), 0o755);
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'publish'),
    );
    await expect(readFile(join(attempt.spool, 'manifest.json'))).rejects.toThrow('ENOENT');
  });
});
