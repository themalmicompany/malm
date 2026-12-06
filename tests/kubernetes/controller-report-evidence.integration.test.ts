import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { startFakeS3 } from '../support/object-storage.fixture.ts';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerExecutionActionSchema,
  controllerExecutionSummarySchema,
  controllerResultEntrySchema,
  controllerResultPageSchema,
  controllerTrialCheckpointSchema,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
  runRecordSchema,
  sealTrialSelection,
  trialAt,
  trialRecordSchema,
} from '@malm/eval-contracts';
import type { ControllerScope, controllerActionClaimSchema } from '@malm/eval-contracts';
import {
  claimTrialAttempt,
  grantTrialStart,
  holdTrialFinalization,
  pinTrialLaunch,
  recordTrialPod,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  applyTrialCapture,
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  releaseCapturedTrial,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import {
  trialCaptureKey,
  trialCaptureStaging,
  verifyTrialCapture,
} from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { acknowledgeTrialReleaseReceipt } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import {
  acknowledgeControllerReportPage,
  claimControllerReport,
  controllerReportKey,
  grantControllerReportTransfer,
  readControllerReportPage,
  readControllerReportSummary,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { stageControllerReportEvidence } from '../../apps/api/src/evals/executions/controller/report/evidence.ts';
import {
  candidate as preparedCandidate,
  config as frozenConfig,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

const host = vi.hoisted(() => ({ stagingRoot: '' }));

// The report coordinator stages as root and hands the files to the runtime group. A non-root test
// host cannot chown, so ownership is carried by the directory modes the production writers set.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    chown: (): Promise<void> => Promise.resolve(),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      Object.defineProperty(handle, 'chown', { value: (): Promise<void> => Promise.resolve() });
      return handle;
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const info = await actual.lstat(...args);
      if (host.stagingRoot && String(args[0]).startsWith(host.stagingRoot)) {
        Object.defineProperty(info, 'uid', { value: 0 });
      }
      return info;
    },
  };
});

let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const bucket = 'test';
const org = '83000000-0000-4000-8000-000000000001';
const evaluation = '83000000-0000-4000-8000-000000000002';
const controllerId = '83000000-0000-4000-8000-000000000003';
const artifact = 'b'.repeat(64);
const trialIds: [string, string] = [
  'scenario-0-coding-agent-0-repeat-1',
  'scenario-0-coding-agent-0-repeat-2',
];
const resources = {
  concurrency: 2,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
  model_calls: 16,
  model_tokens: 524288,
};
const frozen = { ...frozenConfig, evaluation_id: evaluation };
const listing = async (path: string, base = path): Promise<string[]> => {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(path, entry.name);
      return entry.isDirectory() ? listing(full, base) : [relative(base, full)];
    }),
  );
  return nested.flat().sort();
};
// The writers pass a creation mode, which the process umask masks. Derive the mask from a probe file
// instead of reading process.umask(), which Node deprecates.
const fileMode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe.skipIf(!dbUrl)('controller report evidence over real Postgres and object storage', () => {
  let admin: Database;
  let controller: Database;
  const connections: Database[] = [];
  let directory = '';
  let store: ObjectStore;
  let closeServer: (() => Promise<void>) | undefined;
  let summary: z.infer<typeof controllerExecutionSummarySchema>;
  let page: z.infer<typeof controllerResultPageSchema>;
  let scope: z.infer<typeof controllerActionClaimSchema>;
  const checkpoints: z.infer<typeof controllerTrialCheckpointSchema>[] = [];
  const contents: Buffer[][] = [];
  let maskedMode: number | undefined;
  const createdMode = async (mode: number): Promise<number> => {
    if (maskedMode === undefined) {
      const probe = join(directory, `.umask-${randomUUID()}`);
      await writeFile(probe, '', { flag: 'wx', mode: 0o666 });
      maskedMode = 0o666 & ~(await fileMode(probe));
      await rm(probe, { force: true });
    }
    return mode & ~maskedMode;
  };

  const trialFiles = (execution: string, ordinal: number) => {
    const trial = trialAt(execution, frozen, ordinal);
    const record = `trials/${trial.trial_id}/attempts/1/trial.json`;
    const run = runRecordSchema.parse({
      schema_version: '0.2.0',
      execution_id: execution,
      evaluation_id: evaluation,
      status: 'failed',
      created_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      config: frozen,
      grading_policy: 'independent-v1',
      candidate: preparedCandidate,
      trials: [
        {
          trial_id: trial.trial_id,
          scenario_id: trial.scenario_id,
          coding_agent_index: trial.coding_agent_index,
          repetition: trial.repetition,
        },
      ],
      selected_trial_ids: [trial.trial_id],
      redaction_sha256: ['a'.repeat(64)],
      harbor_directory: '/harbor/run',
    });
    const recordBody = trialRecordSchema.parse({
      trial_id: trial.trial_id,
      execution_id: execution,
      attempt: 1,
      scenario_id: trial.scenario_id,
      coding_agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
      status: 'failed',
    });
    const executionBytes = canonicalJson(toJsonValue(run)).bytes;
    const recordBytes = canonicalJson(toJsonValue(recordBody)).bytes;
    return {
      trial,
      record,
      contents: [Buffer.from(executionBytes), Buffer.from(recordBytes)],
      files: [
        {
          path: 'execution.json',
          bytes: executionBytes.byteLength,
          sha256: sha256(executionBytes),
        },
        { path: record, bytes: recordBytes.byteLength, sha256: sha256(recordBytes) },
      ],
    };
  };

  const captureTrial = async (trialScope: ControllerScope) => {
    const ordinal = trialIds.indexOf(trialScope.trial_id);
    expect(ordinal).toBeGreaterThanOrEqual(0);
    const {
      trial,
      record,
      contents: files,
      files: inventory,
    } = trialFiles(trialScope.execution_id, ordinal);
    const launch = {
      protocol: 'kubernetes_attempt_v1' as const,
      intent_id: randomUUID(),
      pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image: 'registry.invalid/fixture@sha256:' + 'a'.repeat(64),
      artifact_sha256: artifact,
      pod_spec_sha256: 'c'.repeat(64),
      created_at: new Date().toISOString(),
    };
    await pinTrialLaunch(controller, trialScope, launch);
    const identity = {
      namespace: launch.namespace,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
      node_name: 'malm-k3s-a',
      node_uid: randomUUID(),
      volume_uid: randomUUID(),
    };
    await recordTrialPod(controller, trialScope, identity);
    await grantTrialStart(controller, trialScope, identity);
    const stop = {
      identity,
      node_runtime_absent: true as const,
      observed_at: new Date().toISOString(),
    };
    await holdTrialFinalization(controller, trialScope, stop);
    const manifest = controllerTrialCheckpointSchema.parse({
      ...trialScope,
      owner_epoch: trialScope.controller_epoch,
      protocol: 'trial_capture_v1',
      schema_version: 1,
      evaluation_id: evaluation,
      action_revision: 1,
      sequence: 1,
      status: 'failed',
      config_sha256: canonicalJson(toJsonValue(frozen)).hash,
      preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
      input_sha256: 'a'.repeat(64),
      release_hash: artifact,
      redaction_checked: true,
      attempts: [
        {
          trial_id: trial.trial_id,
          attempt: 1,
          status: 'failed',
          record,
          grade: null,
          recovery: { status: 'not_started', envelope: null, missing: [] },
        },
      ],
      files: inventory,
    });
    const encoded = canonicalJson(toJsonValue(manifest));
    await planTrialCapture(controller, trialScope, manifest, stop);
    const uploaded: { index: number; transfer_id: string }[] = [];
    for (const [index, file] of manifest.files.entries()) {
      const bytes = files[index];
      expect.assert(bytes);
      const reserved = await reserveTrialCaptureFile(controller, trialScope, encoded.hash, index);
      expect.assert(reserved);
      await store.writeStaging(
        {
          bucket,
          key: trialCaptureStaging(manifest, encoded.hash, index, reserved.transfer.id),
          bytes: file.bytes,
          sha256: file.sha256,
        },
        Readable.from([bytes]),
      );
      await finishTrialCaptureFile(
        controller,
        trialScope,
        encoded.hash,
        index,
        reserved.transfer.id,
        true,
      );
      uploaded.push({ index, transfer_id: reserved.transfer.id });
    }
    const verification = await reserveTrialCaptureVerification(
      controller,
      trialScope,
      encoded.hash,
    );
    expect.assert(verification);
    const verified = await verifyTrialCapture(
      store,
      bucket,
      manifest,
      verification.work,
      encoded.hash,
      uploaded,
      AbortSignal.timeout(30000),
    );
    await finishTrialCaptureVerification(
      controller,
      trialScope,
      encoded.hash,
      verification.transfer.id,
      verified.reference,
      verified.outcome,
    );
    await applyTrialCapture(controller, trialScope, encoded.hash);
    await releaseCapturedTrial(controller, trialScope, {
      identity,
      acknowledgement_sha256: encoded.hash,
      workspace_absent: true as const,
      observed_at: new Date().toISOString(),
    });
    await acknowledgeTrialReleaseReceipt(controller, trialScope);
    return { manifest, reference: verified.reference, contents: files };
  };

  // The report coordinator creates the private evidence directory before staging, so its parent
  // must exist and every refused case leaves that directory empty.
  const prepare = async (name: string) => {
    const path = join(directory, name);
    await mkdir(path, { mode: 0o700 });
    return path;
  };

  const stage = (
    input: z.infer<typeof controllerExecutionSummarySchema>,
    path: string,
    diskBytes = resources.disk_mib * 1024 ** 2,
  ) =>
    stageControllerReportEvidence(
      controller,
      store,
      bucket,
      input,
      path,
      diskBytes,
      AbortSignal.timeout(30000),
    );

  const storePage = async (variant: z.infer<typeof controllerResultPageSchema>) => {
    const encoded = canonicalJson(toJsonValue(variant));
    const saved = await store.putJson(
      { bucket, key: controllerReportKey(scope, encoded.hash, 'page') },
      parseJson(Buffer.from(encoded.bytes).toString('utf8')),
      nativeCheckpointLimits.metadata,
    );
    return { key: saved.key, bytes: saved.bytes, sha256: saved.sha256 };
  };

  const entryWith = (
    entry: z.infer<typeof controllerResultEntrySchema>,
    checkpoint: { key: string; bytes: number; sha256: string },
  ) =>
    controllerResultEntrySchema.parse({
      trial_id: entry.trial_id,
      attempt: entry.attempt,
      scenario_id: entry.scenario_id,
      coding_agent_index: entry.coding_agent_index,
      repetition: entry.repetition,
      status: entry.status,
      task_may_have_started: entry.task_may_have_started,
      checkpoint,
      ordinal: entry.ordinal,
    });

  const pageWith = async (
    replace: (entry: z.infer<typeof controllerResultEntrySchema>, index: number) => unknown,
  ) => {
    const entries = page.entries.map((entry, index) => replace(entry, index));
    return storePage(controllerResultPageSchema.parse({ ...page, entries }));
  };

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-report-evidence');
    url = suiteDatabase.url;
    directory = await mkdtemp(join(await realpath('/tmp'), 'malm246-'));
    host.stagingRoot = directory;
    const fake = await startFakeS3(bucket);
    store = fake.store;
    closeServer = fake.close;
    admin = openDatabase(url);
    connections.push(admin);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    await enrollOrganization(admin, org, 'Report evidence fixture');
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${toJsonValue(frozen)}::jsonb,'api-key','fixture-key') ON CONFLICT (id) DO NOTHING`,
    );
    await admin.execute(sql`ALTER ROLE malm_controller LOGIN PASSWORD 'report-evidence-fixture'`);
    const target = new URL(url);
    target.username = 'malm_controller';
    target.password = 'report-evidence-fixture';
    controller = openDatabase(target.toString());
    connections.push(controller);

    const execution = randomUUID();
    const request = randomUUID();
    const selection = sealTrialSelection(frozen, trialIds);
    const selected = trialIds.map((_id, ordinal) => {
      const trial = trialAt(execution, frozen, ordinal);
      return {
        trial_id: trial.trial_id,
        scenario_id: trial.scenario_id,
        coding_agent_index: trial.coding_agent_index,
        repetition: trial.repetition,
        attempt: trial.attempt,
      };
    });
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: request,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,materialized_count,is_materialized,created_by_kind,created_by_id)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${toJsonValue(frozen)}::jsonb,
        ${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: toJsonValue(selection), trials: selected })}::jsonb,
        'queued',${request}::uuid,2,true,'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit',${toJsonValue(work)}::jsonb,
        ${toJsonValue(resources)}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation)
      VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(preparedCandidate)}::jsonb)`,
    );
    for (const trial of selected) {
      await admin.execute(
        sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status,model_budget)
        VALUES (${org}::uuid,${execution}::uuid,${trial.trial_id},1,${request}::uuid,${'a'.repeat(64)},
          ${frozen.scenarios.findIndex((scenario) => scenario.id === trial.scenario_id)},
          ${trial.coding_agent_index},${trial.repetition},'queued','{"calls":0,"tokens":0}'::jsonb)`,
      );
    }
    const scopes: ControllerScope[] = [];
    for (const trial of selected) {
      const claimed = await claimTrialAttempt(controller, {
        org_id: org,
        execution_id: execution,
        trial_id: trial.trial_id,
        attempt: 1,
        request_id: request,
        controller_id: controllerId,
      });
      expect.assert(claimed);
      scopes.push(claimed);
    }
    for (const trialScope of scopes) {
      const captured = await captureTrial(trialScope);
      checkpoints.push(captured.manifest);
      contents.push(captured.contents);
    }
    await admin.execute(
      sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state,model_budget) VALUES (${org}::uuid,${execution}::uuid,${request}::uuid,${trialIds[0]},1,'grade',${randomUUID()},${toJsonValue(checkpointReferenceSchema.parse({ key: 'fixture/native', sha256: 'a'.repeat(64), bytes: 1 }))}::jsonb,'failed','{"calls":0,"tokens":0}'::jsonb)`,
    );
    scope = {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: request,
      controller_id: controllerId,
      action_revision: 1,
    };
    const closed = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'trials',
      state: 'finished',
      artifact_sha256: artifact,
      resources,
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    });
    await admin.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(closed)}::jsonb WHERE execution_id=${execution}::uuid`,
    );
    await claimControllerReport(controller, scope);
    const built = await readControllerReportPage(controller, scope);
    expect.assert(built);
    page = built;
    const first = built.entries[0];
    expect.assert(first);
    const encoded = canonicalJson(toJsonValue(built));
    const reference = {
      key: controllerReportKey(scope, encoded.hash, 'page'),
      bytes: encoded.bytes.length,
      sha256: encoded.hash,
    };
    await grantControllerReportTransfer(
      controller,
      scope,
      reference,
      'page',
      first.ordinal,
      built.entries.length,
    );
    await store.putJson(
      { bucket, key: reference.key },
      parseJson(Buffer.from(encoded.bytes).toString('utf8')),
      nativeCheckpointLimits.metadata,
    );
    await acknowledgeControllerReportPage(controller, scope, reference);
    summary = await readControllerReportSummary(controller, scope);
  }, 120000);

  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    if (closeServer) {
      store.close();
      await closeServer();
    }
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('stages both released trials with their evidence and one review marker', async () => {
    const target = await prepare('happy');
    expect(summary.result_entries).toBe(2);
    expect(summary.progress.total).toBe(2);
    expect(await stage(summary, target)).toStrictEqual(true);
    const [firstTrial, secondTrial] = trialIds;
    expect(await listing(target)).toStrictEqual([
      '0/checkpoint.json',
      '0/execution.json',
      '0/judge-failed',
      `0/trials/${firstTrial}/attempts/1/trial.json`,
      '1/checkpoint.json',
      '1/execution.json',
      `1/trials/${secondTrial}/attempts/1/trial.json`,
    ]);
    expect(JSON.parse(await readFile(join(target, '0', 'checkpoint.json'), 'utf8'))).toStrictEqual(
      checkpoints[0],
    );
    expect(JSON.parse(await readFile(join(target, '1', 'checkpoint.json'), 'utf8'))).toStrictEqual(
      checkpoints[1],
    );
    expect(await fileMode(join(target, '0', 'checkpoint.json'))).toBe(await createdMode(0o444));
    expect(await fileMode(join(target, '0', 'judge-failed'))).toBe(await createdMode(0o444));
    expect(await readFile(join(target, '0', 'judge-failed'), 'utf8')).toStrictEqual('');
    expect(await fileMode(join(target, '0', 'execution.json'))).toBe(await createdMode(0o440));
    expect(await readFile(join(target, '0', 'execution.json'))).toStrictEqual(contents[0]?.[0]);
    expect(await readFile(join(target, '1', 'execution.json'))).toStrictEqual(contents[1]?.[0]);
  });

  test('refuses an incomplete or mismatched summary without staging anything', async () => {
    const variants = [
      { name: 'unknown', value: { ...summary, status: 'unknown' as const } },
      { name: 'redaction', value: { ...summary, redaction_checked: false } },
      { name: 'entries', value: { ...summary, result_entries: 1 } },
    ];
    for (const variant of variants) {
      const target = await prepare(`refused-${variant.name}`);
      expect(
        await stage(controllerExecutionSummarySchema.parse(variant.value), target),
      ).toStrictEqual(false);
      expect(await listing(target)).toStrictEqual([]);
    }
  });

  test('refuses a result page key that escaped its frozen execution', async () => {
    const other = controllerReportKey(
      {
        org_id: org,
        evaluation_id: evaluation,
        execution_id: scope.execution_id,
        request_id: randomUUID(),
        controller_id: controllerId,
        action_revision: 1,
      },
      'd'.repeat(64),
      'page',
    );
    const input = controllerExecutionSummarySchema.parse({
      ...summary,
      result_pages: { key: other, bytes: 64, sha256: 'd'.repeat(64) },
    });
    await expect(stage(input, join(directory, 'escaped-page'))).rejects.toThrow(
      'Report page escaped its frozen execution.',
    );
  });

  test('refuses a checkpoint key outside the capture prefix', async () => {
    const first = page.entries[0];
    expect.assert(first);
    const reference = await pageWith((entry, index) =>
      index === 0
        ? entryWith(entry, {
            key: `orgs/${randomUUID()}/trial-checkpoints/escaped/1/${'e'.repeat(64)}/manifest.json`,
            bytes: 128,
            sha256: 'e'.repeat(64),
          })
        : entry,
    );
    const input = controllerExecutionSummarySchema.parse({ ...summary, result_pages: reference });
    await expect(stage(input, join(directory, 'escaped-checkpoint'))).rejects.toThrow(
      'Trial checkpoint escaped its frozen execution.',
    );
  });

  test('refuses a checkpoint that differs from the indexed trial', async () => {
    const indexed = checkpoints[0];
    expect.assert(indexed);
    const attempt = indexed.attempts[0];
    expect.assert(attempt);
    const otherTrial = trialIds[1];
    const otherRecord = `trials/${otherTrial}/attempts/1/trial.json`;
    const divergence = [
      {
        name: 'trial',
        manifest: controllerTrialCheckpointSchema.parse({
          ...indexed,
          trial_id: otherTrial,
          attempts: [{ ...attempt, trial_id: otherTrial, record: otherRecord }],
          files: indexed.files.map((file) =>
            file.path === attempt.record ? { ...file, path: otherRecord } : file,
          ),
        }),
      },
      {
        name: 'config',
        manifest: controllerTrialCheckpointSchema.parse({
          ...indexed,
          config_sha256: 'f'.repeat(64),
        }),
      },
    ];
    for (const variant of divergence) {
      const encoded = canonicalJson(toJsonValue(variant.manifest));
      const saved = await store.putJson(
        {
          bucket,
          key: trialCaptureKey(variant.manifest, encoded.hash),
        },
        parseJson(Buffer.from(encoded.bytes).toString('utf8')),
        nativeCheckpointLimits.metadata,
      );
      const reference = await pageWith((entry, index) =>
        index === 0
          ? entryWith(entry, { key: saved.key, bytes: saved.bytes, sha256: saved.sha256 })
          : entry,
      );
      const input = controllerExecutionSummarySchema.parse({
        ...summary,
        result_pages: reference,
      });
      await expect(stage(input, join(directory, `differs-${variant.name}`))).rejects.toThrow(
        'Report checkpoint differs from the indexed trial.',
      );
    }
  });

  test('refuses evidence that does not fit the report disk budget', async () => {
    const target = await prepare('disk');
    expect(await stage(summary, target, 1)).toStrictEqual(false);
    expect(await listing(target)).toStrictEqual([]);
  });
});
