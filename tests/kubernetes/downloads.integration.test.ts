import { expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import {
  canonicalJson,
  toJsonValue,
  ObjectStoreError,
  apiErrorResponseSchema,
  ApiError,
} from '@malm/contracts';
import { sql } from 'drizzle-orm';
import {
  controllerResultPageResponseSchema,
  controllerResultPageSchema,
  executionSchema,
  executionTrialPageSchema,
  resultCaptureManifestSchema,
  runRecordSchema,
  gradeSchema,
  evaluationSchema,
  sealTrialSelection,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import {
  downloadRehearsalSchema,
  cliSuccessSchema,
  cliSavedSuccessSchema,
  cliProcessFailureSchema,
  cliSubmissionResultSchema,
  cliSavedSubmissionResultSchema,
  readRetryAfterSchema,
  controllerDownloadReceiptSchema,
  controllerNativeDownloadReceiptSchema,
} from './downloads.schema.ts';
import { evalLockSchema } from '../../apps/cli/src/api-client/evals/setup/setup.schema.ts';
import { submissionReceiptSchema } from '../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { savedActionReceiptSchema } from '../../apps/cli/src/api-client/evals/saved/saved.schema.ts';
import { verifyControllerSavedActions } from './saved-actions.ts';
import { verifyControllerSavedReview } from './saved-judge.ts';
import { verifyControllerThroughput } from './throughput.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

const inputPath = process.env['MALM_KUBERNETES_DOWNLOAD_INPUT'];
const nativeFixture = process.env['MALM_KUBERNETES_NATIVE_RERUN'] === '1';
const savedFixture = process.env['MALM_KUBERNETES_SAVED_ACTIONS'] === '1';
const throughputFixture = process.env['MALM_KUBERNETES_THROUGHPUT'] === '1';
const inspectPassingNativeDownload = async (directory: string, hash: string) => {
  const receipt = controllerNativeDownloadReceiptSchema.parse(
    JSON.parse(await readFile(join(directory, '.malm-download.json'), 'utf8')),
  );
  expect(canonicalJson(toJsonValue(receipt.manifest)).hash).toBe(hash);
  for (const file of receipt.manifest.files) {
    const bytes = await readFile(join(directory, file.path));
    expect({
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }).toStrictEqual({ bytes: file.bytes, sha256: file.sha256 });
  }
  const attempt = receipt.manifest.attempts[0];
  expect.assert(attempt?.grade);
  const grade = gradeSchema.parse(
    JSON.parse(await readFile(join(directory, attempt.grade), 'utf8')),
  );
  expect(grade.basis?.task_outcome).toBe('completed');
  expect.assert(
    grade.checks.findings.length > 0 &&
      grade.checks.findings.every((finding) => finding.verdict === 'pass'),
  );
};
test.skipIf(!inputPath)(
  'live API and packaged CLI read acknowledged trial evidence after storage restart',
  async () => {
    expect.assert(inputPath);
    const text = await readFile(inputPath, 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024 ** 2);
    const input = downloadRehearsalSchema.parse(JSON.parse(text));
    expect(input.native_rerun).toBe(nativeFixture);
    expect(input.saved_actions).toBe(savedFixture);
    for (const value of [input.database_url, input.migration_database_url, input.endpoint]) {
      const url = new URL(value);
      expect(url.hostname).toBe('127.0.0.1');
    }
    expect.assert(new URL(input.database_url).pathname.startsWith('/malm_kubernetes_'));
    expect(new URL(input.database_url).username).toBe('malm_api');
    const migrationTarget = new URL(input.migration_database_url);
    const apiTarget = new URL(input.database_url);
    expect({
      database: migrationTarget.pathname,
      port: migrationTarget.port,
      role: migrationTarget.username,
    }).toStrictEqual({ database: apiTarget.pathname, port: apiTarget.port, role: 'postgres' });
    await migrate(input.migration_database_url);
    await migrate(input.migration_database_url);
    expect.assert(input.output.startsWith(resolve('.local/kubernetes') + '/'));
    await mkdir(input.output, { mode: 0o700 });
    const key = 'malm_' + randomUUID();
    const identity = {
      id: 'fixture-key',
      subject: input.manifest.org_id,
      revoked: false,
      expired: false,
      expiration: null,
    };
    const identities = new Map<string, typeof identity>([[key, identity]]);
    const pool = openDatabase(input.database_url);
    const store = createObjectStore({
      endpoint: input.endpoint,
      region: input.region,
      accessKeyId: input.access_key,
      secretAccessKey: input.secret_key,
    });
    let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
    try {
      servers = await buildServers({
        ...unusedBuiltIn,
        pool,
        verifyBuiltInApiKey: (secret) => {
          const current = identities.get(secret);
          return current
            ? Promise.resolve({
                actor: { kind: 'api-key', id: current.id },
                org_id: current.subject,
              })
            : Promise.reject(
                new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid organization API key.'),
              );
        },
        storage: { store, bucket: input.bucket },
      });
      let port = 0;
      const resumeReceipt = input.resume_rerun_receipt ?? input.resume_saved_receipt;
      if (resumeReceipt) {
        expect(input.rerun_admission || input.saved_actions).toBe(true);
        expect.assert(resolve(resumeReceipt).startsWith(resolve('.local/kubernetes/downloads-')));
        const saved = savedActionReceiptSchema.parse(
          JSON.parse(await readFile(resumeReceipt, 'utf8')),
        );
        const address = new URL(saved.origin);
        expect({
          protocol: address.protocol,
          host: address.hostname,
          org: saved.organization_id,
          evaluation: saved.evaluation_id,
          execution: saved.execution_id,
          action: saved.action,
          baseline: saved.request.baseline_sha256,
        }).toStrictEqual({
          protocol: 'http:',
          host: '127.0.0.1',
          org: input.manifest.org_id,
          evaluation: input.manifest.evaluation_id,
          execution: input.manifest.execution_id,
          action: input.resume_saved_receipt ? (input.saved_judge ? 'judge' : 'grade') : 'rerun',
          baseline: canonicalJson(
            toJsonValue(
              input.resume_saved_receipt && !input.saved_judge
                ? input.historical_parent
                : input.manifest,
            ),
          ).hash,
        });
        port = Number(address.port);
        expect.assert(Number.isInteger(port) && port > 1024 && port < 65536);
      }
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port });
      const manifest = input.manifest,
        hash = canonicalJson(toJsonValue(manifest)).hash;
      const root = `/v1/orgs/${manifest.org_id}/executions/${manifest.execution_id}`;
      let readRateLimitWaits = 0;
      const request = async (path: string, token: string | null = key) => {
        const send = () =>
          fetch(origin + path, {
            headers: token ? { authorization: 'Bearer ' + token } : {},
            signal: AbortSignal.timeout(15000),
          });
        const response = await send();
        if (response.status !== 429) {
          return response;
        }
        const seconds = readRetryAfterSchema.parse(response.headers.get('retry-after'));
        await response.body?.cancel();
        readRateLimitWaits += 1;
        await delay(seconds * 1000);
        return send();
      };
      expect((await request(root, null)).status).toBe(401);
      expect((await request(root, 'invalid')).status).toBe(401);
      expect((await request(root.replace(manifest.org_id, randomUUID()))).status).toBe(404);
      const response = await request(root + '/checkpoint');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(
        canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await response.json()))).hash,
      ).toBe(hash);
      let cliCredential = key;
      let cliHome = input.output;
      const cli = async (args: string[], expectedExit = 0) => {
        const result = await promisify(execFile)(
          process.execPath,
          [
            resolve('apps/cli/dist/index.js'),
            '--json',
            '--api-origin',
            origin,
            '--allow-loopback-http',
            ...args,
          ],
          {
            env: {
              PATH: process.env['PATH'],
              HOME: cliHome,
              MALM_HOME: cliHome,
              MALM_API_KEY: cliCredential,
            },
            timeout: throughputFixture
              ? 7200000
              : input.native_rerun || input.saved_actions
                ? 720000
                : 120000,
            maxBuffer: 1024 ** 2,
          },
        ).catch(async (error: unknown) => {
          const details = cliProcessFailureSchema.safeParse(error).data;
          if (expectedExit && details?.code === expectedExit && details.stdout) {
            return { stdout: details.stdout };
          }
          const path = join(input.output, 'cli-failure-' + randomUUID() + '.json');
          await writeFile(
            path,
            JSON.stringify({
              arguments: args,
              stdout: details?.stdout ?? null,
              stderr: details?.stderr ?? null,
            }),
            { mode: 0o600, flag: 'wx' },
          );
          throw new Error('Packaged CLI failed; inspect private ' + path);
        });
        const versionTwo =
          (args[0] === 'execution' &&
            ['grade', 'rerun', 'render', 'review'].includes(args[1] ?? '')) ||
          (args[0] === 'eval' && ['setup', 'execute'].includes(args[1] ?? ''));
        return (versionTwo ? cliSavedSuccessSchema : cliSuccessSchema).parse(
          JSON.parse(result.stdout),
        ).data;
      };
      const ids = ['--evaluation', manifest.evaluation_id, '--execution', manifest.execution_id];
      if (manifest.protocol === 'controller_execution_checkpoint_v1') {
        expect(manifest.progress.total).toBeLessThanOrEqual(1000);
        const nativeEntries = [];
        let ref = manifest.result_pages,
          entries = 0,
          pages = 0;
        while (ref) {
          const cursor = Buffer.from(canonicalJson(toJsonValue(ref)).bytes).toString('base64url');
          const response = await request(`${root}/result-pages?baseline=${hash}&cursor=${cursor}`);
          expect(response.status).toBe(200);
          const result = controllerResultPageResponseSchema.parse(await response.json());
          expect(result.checkpoint_sha256).toBe(hash);
          expect.assert(result.page);
          const encoded = canonicalJson(toJsonValue(result.page));
          expect({ bytes: encoded.bytes.length, sha256: encoded.hash }).toStrictEqual({
            bytes: ref.bytes,
            sha256: ref.sha256,
          });
          for (const entry of result.page.entries) {
            expect(entry.ordinal).toBe(entries++);
            if (entry.task_may_have_started) {
              expect.assert(entry.checkpoint);
              nativeEntries.push(entry);
            } else {
              expect(entry.checkpoint).toBe(null);
            }
          }
          ref = result.page.next;
          pages++;
        }
        expect({ entries, pages }).toStrictEqual({
          entries: manifest.result_entries,
          pages: Math.ceil(manifest.result_entries / 100),
        });
        let historicalParent: string | null = null;
        if (input.historical_parent) {
          const original = input.historical_parent;
          historicalParent = canonicalJson(toJsonValue(original)).hash;
          expect(historicalParent).not.toBe(hash);
          expect({
            org: original.org_id,
            evaluation: original.evaluation_id,
            execution: original.execution_id,
            revision: original.action_revision + 1,
          }).toStrictEqual({
            org: manifest.org_id,
            evaluation: manifest.evaluation_id,
            execution: manifest.execution_id,
            revision: manifest.action_revision,
          });
          const checkpoint = await request(`${root}/checkpoint?baseline=${historicalParent}`);
          expect(checkpoint.status).toBe(200);
          expect(
            canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await checkpoint.json())))
              .hash,
          ).toBe(historicalParent);
          const pageResponse = await request(`${root}/result-pages?baseline=${historicalParent}`);
          expect(pageResponse.status).toBe(200);
          const page = controllerResultPageResponseSchema.parse(await pageResponse.json());
          expect(page.checkpoint_sha256).toBe(historicalParent);
          expect(page.page?.request_id).toBe(original.request_id);
          if (!input.resume_saved_receipt) {
            expect(page.page?.entries[0]?.attempt).toBe(1);
          }
          const artifact = await request(`${root}/artifacts/0?baseline=${historicalParent}`);
          expect(artifact.status).toBe(200);
          const bytes = Buffer.from(await artifact.arrayBuffer());
          expect({
            bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          }).toStrictEqual({ bytes: original.files[0]?.bytes, sha256: original.files[0]?.sha256 });
          expect(bytes.toString()).toBe(original.inline_report_html);
        }
        const invalid = Buffer.from(
          JSON.stringify({ key: `orgs/${randomUUID()}/page`, bytes: 1, sha256: 'a'.repeat(64) }),
        ).toString('base64url');
        expect((await request(`${root}/result-pages?cursor=${invalid}`)).status).toBe(404);
        expect((await request(`${root}/result-pages?cursor=!`)).status).toBe(400);
        const results = await cli(
          ['execution', 'results', ...ids, '--check'],
          input.expected_verdict === 'passed' ? 0 : input.expected_verdict === 'failed' ? 2 : 3,
        );
        expect.assert(results && typeof results === 'object' && !Array.isArray(results));
        expect(results['verdict']).toBe(input.expected_verdict);
        expect(results['grading']).toStrictEqual(
          manifest.grading ?? {
            total: manifest.progress.total,
            passed: 0,
            failed: 0,
            incomplete: manifest.progress.total,
          },
        );
        const output = join(input.output, 'parent-download');
        const downloaded = await cli(['execution', 'download', ...ids, '--output', output]);
        const receipt = controllerDownloadReceiptSchema.parse(
          JSON.parse(await readFile(join(output, '.malm-download.json'), 'utf8')),
        );
        const saved = await readFile(join(output, receipt.execution_summary_path ?? 'report.html'));
        expect({
          bytes: saved.length,
          sha256: createHash('sha256').update(saved).digest('hex'),
        }).toStrictEqual({ bytes: manifest.files[0]?.bytes, sha256: manifest.files[0]?.sha256 });
        expect(saved.toString()).toBe(manifest.inline_report_html);
        if (manifest.result_entries > 1 && nativeEntries.length > 0) {
          const report = await readFile(join(output, 'report.html'), 'utf8');
          expect(report).toContain('<caption>Selected trials</caption>');
          expect(report).toContain(`href="trial-results/${String(nativeEntries[0]?.ordinal)}/"`);
        }
        expect(receipt.complete).toBe(true);
        expect(canonicalJson(toJsonValue(receipt.manifest)).hash).toBe(hash);
        let savedEntries = 0;
        for (const file of await readdir(join(output, 'result-pages'))) {
          const page = controllerResultPageSchema.parse(
            JSON.parse(await readFile(join(output, 'result-pages', file), 'utf8')),
          );
          savedEntries += page.entries.length;
        }
        expect(savedEntries).toBe(manifest.result_entries);
        for (const entry of nativeEntries) {
          expect.assert(entry.checkpoint);
          await inspectPassingNativeDownload(
            join(output, 'trial-results', String(entry.ordinal)),
            entry.checkpoint.sha256,
          );
        }
        let rerunAdmission: { request_id: string; action_revision: number } | null = null;
        let rerunManifest: ReturnType<typeof resultCaptureManifestSchema.parse> | null = null;
        if (input.throughput_source) {
          expect(throughputFixture).toBe(true);
          const measured = await verifyControllerThroughput({
            database: input.migration_database_url,
            manifest,
            output: input.output,
            root,
            source: input.throughput_source,
            cli,
            get: request,
            inspectNative: inspectPassingNativeDownload,
          });
          await writeFile(
            join(input.output, 'verification.json'),
            JSON.stringify(
              {
                protocol: 'controller_throughput_v1',
                packaged_cli: true,
                api_live_http: true,
                synthetic_api_key_verifier: true,
                post_storage_restart: input.post_storage_restart,
                ...measured,
              },
              null,
              2,
            ) + '\n',
            { mode: 0o600, flag: 'wx' },
          );
          return;
        }
        const savedActions = input.saved_actions
          ? await (input.saved_judge ? verifyControllerSavedReview : verifyControllerSavedActions)({
              database: input.migration_database_url,
              output: input.output,
              manifest,
              root,
              ids,
              resumeReceipt: input.resume_saved_receipt,
              previous: input.historical_parent,
              faultControl: input.saved_fault_control,
              faultMode: input.saved_fault,
              savedRowsBefore: input.saved_rows_before,
              cli,
              get: request,
              post: (path, body) =>
                fetch(origin + path, {
                  method: 'POST',
                  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                  signal: AbortSignal.timeout(15000),
                }),
            })
          : [];
        if (input.rerun_admission || input.native_rerun) {
          expect.assert(manifest.preparation_sha256);
          const trial = 'scenario-0-coding-agent-0-repeat-1';
          const admin = openDatabase(input.migration_database_url);
          const snapshot = () =>
            admin.execute(sql`SELECT s.prepared_image,s.preparation,
            (SELECT md5(string_agg(to_jsonb(a)::text,'' ORDER BY a.trial_id,a.attempt)) FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.attempt=1) AS original_attempts
            FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id}`);
          try {
            const before = (await snapshot()).rows;
            if (input.native_rerun) {
              expect(
                (
                  await admin.execute(sql`SELECT r.request->>'request_id' AS request_id,
                (r.request->>'action_revision')::int AS action_revision,
                (SELECT count(*)::int FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id) AS attempts
                FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id}`)
                ).rows,
              ).toStrictEqual([
                {
                  request_id: manifest.request_id,
                  action_revision: manifest.action_revision,
                  attempts: manifest.result_entries,
                },
              ]);
            }
            await cli(['execution', 'rerun', ...ids, '--trial', trial, '--dry-run']);
            const accepted = cliSavedSubmissionResultSchema.parse(
              await cli([
                'execution',
                'rerun',
                ...ids,
                ...(input.resume_rerun_receipt
                  ? ['--resume', input.resume_rerun_receipt]
                  : ['--trial', trial]),
              ]),
            );
            const saved = savedActionReceiptSchema.parse(
              JSON.parse(await readFile(accepted.receipt_path, 'utf8')),
            );
            expect(accepted.execution.request_id).toBe(saved.request.request_id);
            expect(saved.request.expected_revision).toBe(manifest.action_revision);
            const replays = await Promise.all([
              cli(['execution', 'rerun', ...ids, '--resume', accepted.receipt_path]),
              cli(['execution', 'rerun', ...ids, '--resume', accepted.receipt_path]),
            ]);
            for (const value of replays) {
              const replayed = cliSavedSubmissionResultSchema.parse(value).execution;
              expect(replayed.request_id).toBe(accepted.execution.request_id);
            }
            const stale = await fetch(origin + root + '/rerun', {
              method: 'POST',
              headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
              body: JSON.stringify({ ...saved.request, request_id: randomUUID() }),
              signal: AbortSignal.timeout(15000),
            });
            expect(stale.status).toBe(409);
            expect(apiErrorResponseSchema.parse(await stale.json()).error.code).toBe(
              'EXECUTION_RERUN_BASELINE_STALE',
            );
            expect(
              (
                await admin.execute(
                  sql`SELECT count(*)::int AS count FROM malm.attempts WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND request_id=${saved.request.request_id}`,
                )
              ).rows,
            ).toStrictEqual([{ count: 1 }]);
            if (input.native_rerun) {
              const watched: Awaited<ReturnType<typeof cli>> = await cli([
                'execution',
                'watch',
                ...ids,
                '--request',
                saved.request.request_id,
                '--details',
                '--timeout',
                '600',
                '--interval',
                '1',
              ]);
              expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
              expect(executionSchema.parse(watched['execution']).status).toBe('completed');
              const response = await request(root + '/checkpoint');
              expect(response.status).toBe(200);
              rerunManifest = resultCaptureManifestSchema.parse(await response.json());
              expect.assert(
                'protocol' in rerunManifest &&
                  rerunManifest.protocol === 'controller_execution_checkpoint_v1',
              );
              expect({
                request: rerunManifest.request_id,
                revision: rerunManifest.action_revision,
                grading: rerunManifest.grading,
              }).toStrictEqual({
                request: saved.request.request_id,
                revision: manifest.action_revision + 1,
                grading: { total: 2, passed: 2, failed: 0, incomplete: 0 },
              });
              const page = controllerResultPageResponseSchema.parse(
                await (await request(root + '/result-pages')).json(),
              );
              expect(
                page.page?.entries.map((entry) => ({
                  trial_id: entry.trial_id,
                  attempt: entry.attempt,
                })),
              ).toStrictEqual([
                { trial_id: trial, attempt: 2 },
                { trial_id: 'scenario-0-coding-agent-0-repeat-2', attempt: 1 },
              ]);
              expect(
                (
                  await admin.execute(
                    sql`SELECT status,retention_state,released_at IS NOT NULL AS released,pod_identity->>'node_name' AS node FROM malm.attempts WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND request_id=${saved.request.request_id}`,
                  )
                ).rows,
              ).toStrictEqual([
                {
                  status: 'completed',
                  retention_state: 'released',
                  released: true,
                  node: input.rerun_node,
                },
              ]);
              const rerunOutput = join(input.output, 'rerun-download');
              await cli(['execution', 'download', ...ids, '--output', rerunOutput]);
              const finalReceipt = controllerDownloadReceiptSchema.parse(
                JSON.parse(await readFile(join(rerunOutput, '.malm-download.json'), 'utf8')),
              );
              expect(canonicalJson(toJsonValue(finalReceipt.manifest)).hash).toBe(
                canonicalJson(toJsonValue(rerunManifest)).hash,
              );
              const original = await request(`${root}/checkpoint?baseline=${hash}`);
              expect(original.status).toBe(200);
              expect(
                canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await original.json())))
                  .hash,
              ).toBe(hash);
              const historicalOutput = join(input.output, 'original-attempt');
              await cli([
                'execution',
                'download',
                ...ids,
                '--trial',
                trial,
                '--attempt',
                '1',
                '--output',
                historicalOutput,
              ]);
              expect.assert(nativeEntries[0]?.checkpoint);
              await inspectPassingNativeDownload(
                historicalOutput,
                nativeEntries[0].checkpoint.sha256,
              );
              expect.assert(page.page);
              for (const entry of page.page.entries) {
                expect.assert(entry.checkpoint);
                await inspectPassingNativeDownload(
                  join(rerunOutput, 'trial-results', String(entry.ordinal)),
                  entry.checkpoint.sha256,
                );
              }
            } else {
              const current = await request(`${root}/trials/${trial}`);
              expect(current.status).toBe(200);
              const execution = executionSchema.parse(await (await request(root)).json());
              expect(await current.json()).toStrictEqual({
                trial_id: trial,
                scenario_id: execution.config_snapshot.scenarios[0]?.id,
                coding_agent_index: 0,
                repetition: 1,
                attempt: 2,
                status: 'queued',
                retained: false,
                checkpoint: null,
              });
              const previous = await request(`${root}/checkpoint?baseline=${hash}`);
              expect(previous.status).toBe(200);
              expect(
                canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await previous.json())))
                  .hash,
              ).toBe(hash);
              const checking = await cli(['execution', 'results', ...ids, '--check'], 3);
              expect.assert(checking && typeof checking === 'object' && !Array.isArray(checking));
              expect(checking['verdict']).toBe('incomplete');
              const cancelled = await fetch(origin + root + '/cancel', {
                method: 'POST',
                headers: { authorization: 'Bearer ' + key },
                signal: AbortSignal.timeout(15000),
              });
              expect(cancelled.status).toBe(200);
              expect(executionSchema.parse(await cancelled.json()).status).toBe('cancelled');
              expect((await snapshot()).rows).toStrictEqual(before);
              expect(
                (
                  await admin.execute(
                    sql`SELECT s.action AS controller_action,count(*) FILTER (WHERE a.controller_id IS NOT NULL)::int AS owned FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.org_id=e.org_id AND a.execution_id=e.id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id} AND a.request_id=${saved.request.request_id} GROUP BY s.action`,
                  )
                ).rows,
              ).toStrictEqual([{ controller_action: null, owned: 0 }]);
            }
            expect((await snapshot()).rows).toStrictEqual(before);
            rerunAdmission = {
              request_id: saved.request.request_id,
              action_revision: saved.request.expected_revision + 1,
            };
          } finally {
            await admin.$client.end();
          }
        }
        const evidence = {
          protocol: 'controller_parent_download_v1',
          manifest_sha256: hash,
          api_live_http: true,
          packaged_cli: true,
          post_storage_restart: input.post_storage_restart,
          synthetic_api_key_verifier: true,
          actual_r2_verified: false,
          entries,
          pages,
          results,
          download: downloaded,
          read_rate_limit_waits: readRateLimitWaits,
          rerun_admission: rerunAdmission,
          historical_parent_sha256: historicalParent,
          rerun_manifest: rerunManifest,
          native_downloads: nativeEntries.length,
          ...(savedActions.length ? { saved_actions: savedActions } : {}),
        };
        await writeFile(
          join(input.output, 'verification.json'),
          JSON.stringify(evidence, null, 2) + '\n',
          { mode: 0o600, flag: 'wx' },
        );
        return;
      }
      const historical = await request(
        `${root}/trials/${manifest.trial_id}/attempts/${String(manifest.attempt)}/checkpoint`,
      );
      expect(historical.status).toBe(200);
      expect(
        canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await historical.json()))).hash,
      ).toBe(hash);
      const gradingProbe = openDatabase(input.migration_database_url);
      try {
        await expect(
          gradingProbe.execute(
            sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{outcome}','{"verdict":"passed"}'::jsonb) WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND trial_id=${manifest.trial_id} AND attempt=${manifest.attempt}`,
          ),
        ).rejects.toMatchObject({ cause: { message: 'CONTROLLER_GRADING_IMMUTABLE' } });
      } finally {
        await gradingProbe.$client.end();
      }
      const integrity: string[] = [];
      const payload = Buffer.alloc(256 * 1024, 42);
      for (const kind of ['corrupt', 'partial'] as const) {
        const gate = Promise.withResolvers<undefined>();
        const started = Promise.withResolvers<undefined>();
        const stream = Readable.from(
          (async function* () {
            yield payload.subarray(0, 128 * 1024);
            started.resolve(undefined);
            await gate.promise;
            if (kind === 'corrupt') {
              const tail = Buffer.from(payload.subarray(128 * 1024));
              tail[tail.length - 1] = 43;
              yield tail;
            }
          })(),
        );
        const probe = `${root.replace('/v1/', '').replace('/evals/', '/evaluations/')}/integrity-probes/${randomUUID()}`;
        const reference = {
          bucket: input.bucket,
          key: probe + '/staging/bytes',
          bytes: payload.length,
          sha256: createHash('sha256').update(payload).digest('hex'),
        };
        const writing = store.writeStaging(reference, stream).then(
          () => null,
          (error: unknown) => error,
        );
        try {
          await Promise.race([
            started.promise,
            writing.then(() => {
              throw new Error('Staging failed before its partial body could be inspected.');
            }),
          ]);
          expect((await request(root)).status).toBe(200);
          const cancellation = await fetch(origin + root + '/cancel', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key },
            signal: AbortSignal.timeout(15000),
          });
          expect(cancellation.status).toBe(200);
          // This retained execution is terminal; cancellation must not create new work.
          expect(executionSchema.parse(await cancellation.json()).status).toBe('completed');
        } finally {
          gate.resolve(undefined);
        }
        const failure = await writing;
        expect.assert(failure instanceof ObjectStoreError);
        expect(failure.code).toBe(
          kind === 'corrupt' ? 'object_hash_mismatch' : 'object_size_mismatch',
        );
        await expect(
          store.seal({ ...reference, key: probe + '/objects/bytes' }, reference.key),
        ).rejects.toMatchObject({ code: 'object_not_found' });
        const unchanged = await request(root + '/checkpoint');
        expect(unchanged.status).toBe(200);
        expect(
          canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await unchanged.json())))
            .hash,
        ).toBe(hash);
        integrity.push(failure.code);
      }
      const watched = await cli(['execution', 'watch', ...ids, '--once', '--details']);
      expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
      const execution = executionSchema.parse(watched['execution']);
      expect(execution.worker_id).toBeNull();
      expect(execution.status).toBe('completed');
      expect(execution.progress).toStrictEqual({
        total: 1,
        queued: 0,
        preparing: 0,
        running: 0,
        finalizing: 0,
        stopping: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        retained: 0,
        ...(execution.selection_manifest
          ? {
              requested_concurrency: execution.config_snapshot.settings.concurrency,
              effective_concurrency: 1,
              admitted_pending: 0,
              materialized: 1,
            }
          : {}),
      });
      const trials = executionTrialPageSchema.parse(
        await cli(['execution', 'trials', ...ids, '--limit', '1']),
      );
      expect(trials.items[0]?.trial_id).toBe(manifest.trial_id);
      expect(trials.next_cursor).toBe(null);
      const empty = executionTrialPageSchema.parse(
        await cli(['execution', 'trials', ...ids, '--cursor', manifest.trial_id]),
      );
      expect(empty.items).toStrictEqual([]);
      const results = await cli(
        ['execution', 'results', ...ids, '--check'],
        input.expected_verdict === 'failed' ? 2 : 0,
      );
      expect.assert(results && typeof results === 'object' && !Array.isArray(results));
      expect(results['verdict']).toBe(input.expected_verdict);
      expect(execution.config_snapshot.scenarios).toHaveLength(1);
      expect(execution.config_snapshot.agents).toHaveLength(1);
      const created = await fetch(origin + `/v1/orgs/${manifest.org_id}/evaluations`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Large preview compatibility fixture',
          config: {
            ...execution.config_snapshot,
            settings: { repetitions: 1000, concurrency: 50 },
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
      expect(created.status).toBe(201);
      const definition = evaluationSchema.parse(await created.json());
      const preview = await cli(['eval', 'execute', '--evaluation', definition.id, '--dry-run']);
      expect(preview).toStrictEqual({
        evaluation_id: definition.id,
        organization_id: manifest.org_id,
        dry_run: true,
        revision: 1,
        inputs_ready: false,
        requested_concurrency: 50,
        effective_concurrency: 1,
        trial_allowance: 16,
        trial_count: 1000,
        selection_manifest: sealTrialSelection(definition.config),
        trials: Array.from({ length: 64 }, (_, index) => ({
          trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
          scenario_id: definition.config.scenarios[0]?.id,
          coding_agent_index: 0,
          repetition: index + 1,
          attempt: 1,
        })),
      });
      const output = join(input.output, 'download');
      const downloaded = await cli(['execution', 'download', ...ids, '--output', output]);
      const historicalOutput = join(input.output, 'historical');
      await cli([
        'execution',
        'download',
        ...ids,
        '--trial',
        manifest.trial_id,
        '--attempt',
        String(manifest.attempt),
        '--output',
        historicalOutput,
      ]);
      for (const directory of [output, historicalOutput]) {
        for (const file of manifest.files) {
          const body = await readFile(join(directory, file.path));
          expect(body.length).toBe(file.bytes);
          expect(createHash('sha256').update(body).digest('hex')).toBe(file.sha256);
        }
        const native = runRecordSchema.parse(
          JSON.parse(await readFile(join(directory, 'execution.json'), 'utf8')),
        );
        expect(native.status).toBe('completed');
        const selected = manifest.attempts[0];
        expect.assert(selected?.grade);
        const grade = gradeSchema.parse(
          JSON.parse(await readFile(join(directory, selected.grade), 'utf8')),
        );
        expect(grade.basis?.task_outcome).toBe('completed');
        expect.assert(
          grade.checks.findings.length > 0 &&
            grade.checks.findings.every((item) => ['pass', 'fail'].includes(item.verdict)),
        );
        expect(grade.checks.findings.some((item) => item.verdict === 'fail')).toBe(
          input.expected_verdict === 'failed',
        );
        const report = manifest.files.find((file) => file.path.endsWith('/report.html'));
        expect.assert(report);
        expect.assert((await readFile(join(directory, report.path), 'utf8')).includes('<html'));
      }
      const largeOrg = randomUUID(),
        largeKey = 'malm_' + randomUUID(),
        largeIdentity = {
          ...identity,
          id: 'fixture-key-' + randomUUID(),
          subject: largeOrg,
        };
      identities.set(largeKey, largeIdentity);
      const admin = openDatabase(input.migration_database_url);
      let submitted: ReturnType<typeof cliSubmissionResultSchema.parse>;
      try {
        await enrollOrganization(admin, largeOrg, 'Large submission fixture');
        cliHome = join(input.output, 'submission');
        cliCredential = largeKey;
        await mkdir(join(cliHome, 'fixture'), { mode: 0o700, recursive: true });
        expect(execution.config_snapshot.source).toStrictEqual({
          kind: 'local',
          path: 'fixture/fixture-cli.mjs',
        });
        const source = await readFile(resolve('.local/kubernetes/fixture-dist/fixture-cli.mjs'));
        await writeFile(join(cliHome, 'fixture/fixture-cli.mjs'), source, {
          flag: 'wx',
          mode: 0o700,
        });
        const configPath = join(cliHome, 'eval.json');
        await writeFile(
          configPath,
          JSON.stringify({
            ...execution.config_snapshot,
            settings: { repetitions: 100, concurrency: 50 },
            evaluation_id: undefined,
          }),
          { flag: 'wx', mode: 0o600 },
        );
        await cli(['eval', 'setup', 'large-submission-fixture', '--config', configPath]);
        const setupLock = evalLockSchema.parse(
          JSON.parse(await readFile(join(cliHome, '.malm', 'eval.lock.json'), 'utf8')),
        );
        const setup = setupLock.entries.find((entry) => entry.organization_id === largeOrg);
        expect.assert(setup);
        expect(setup.files).toStrictEqual([
          {
            path: 'fixture/fixture-cli.mjs',
            bytes: source.byteLength,
            sha256: createHash('sha256').update(source).digest('hex'),
          },
        ]);
        expect(setup.organization_id).toBe(largeOrg);
        expect((await request(root, largeKey)).status).toBe(404);
        submitted = cliSubmissionResultSchema.parse(
          await cli(['eval', 'execute', '--evaluation', setup.evaluation_id]),
        );
        const saved = submissionReceiptSchema.parse(
          JSON.parse(await readFile(submitted.receipt_path, 'utf8')),
        );
        const frozen = hostedEvalConfigSchema.parse({
          ...JSON.parse(await readFile(configPath, 'utf8')),
          evaluation_id: setup.evaluation_id,
        });
        const accepted = submitted.execution;
        expect(accepted).toStrictEqual({
          id: saved.execution_id,
          org_id: largeOrg,
          evaluation_id: setup.evaluation_id,
          config_snapshot: frozen,
          input_manifest: setup.input_reference,
          selected_trials: [],
          selection_manifest: sealTrialSelection(frozen),
          status: 'queued',
          work_request: {
            request_id: saved.request.request_id,
            request_hash: saved.request_sha256,
            action: 'execute',
            action_revision: 1,
            state: 'queued',
            requested_by: { kind: 'api-key', id: largeIdentity.id },
            requested_at: accepted.work_request.requested_at,
            traceparent: accepted.work_request.traceparent,
          },
          resources: {
            concurrency: 50,
            cpu_millis: 1000,
            memory_mib: 1792,
            disk_mib: 1024,
            pids: 256,
            timeout_seconds: 120,
            model_calls: 1600,
            model_tokens: 52428800,
          },
          worker_id: null,
          owner_epoch: 0,
          cancel_requested_at: null,
          created_at: accepted.created_at,
          updated_at: accepted.created_at,
        });
        const path = `/v1/orgs/${largeOrg}/executions`;
        expect((await request(path + '/' + accepted.id, key)).status).toBe(404);
        const queued = executionSchema.parse(
          await (await request(path + '/' + accepted.id, largeKey)).json(),
        );
        expect(queued.progress).toStrictEqual({
          total: 100,
          queued: 100,
          preparing: 0,
          running: 0,
          finalizing: 0,
          stopping: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
          unknown: 0,
          retained: 0,
          requested_concurrency: 50,
          effective_concurrency: 50,
          admitted_pending: 0,
          materialized: 0,
        });
        const post = (body: typeof saved.request) =>
          fetch(origin + path, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + largeKey, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
          });
        const replay = await post(saved.request);
        expect(replay.status).toBe(202);
        expect(executionSchema.parse(await replay.json())).toStrictEqual(accepted);
        const conflict = await post({
          ...saved.request,
          trials: ['scenario-0-coding-agent-0-repeat-1'],
        });
        expect(conflict.status).toBe(409);
        expect(apiErrorResponseSchema.parse(await conflict.json()).error.code).toBe(
          'EXECUTION_REQUEST_CONFLICT',
        );
        expect(
          (
            await admin.execute(
              sql`SELECT e.materialized_count::int,e.is_materialized AS materialization_complete,COALESCE(s.reserved_bytes,0)::text AS output_reserved_bytes,COALESCE(s.reserved_operations,0)::text AS output_reserved_operations,(SELECT count(*)::int FROM malm.attempts WHERE execution_id=e.id) AS attempt_rows FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${largeOrg} AND e.id=${accepted.id}`,
            )
          ).rows,
        ).toStrictEqual([
          {
            materialized_count: 0,
            materialization_complete: false,
            output_reserved_bytes: '0',
            output_reserved_operations: '0',
            attempt_rows: 0,
          },
        ]);
      } finally {
        await admin.$client.end();
      }
      const evidence = {
        protocol: 'native_controller_download_v1',
        manifest_sha256: hash,
        api_live_http: true,
        packaged_cli: true,
        post_storage_restart: true,
        synthetic_api_key_verifier: true,
        current_and_historical_downloads_verified: true,
        transfer_integrity_failures: integrity,
        api_reads_and_terminal_cancel_during_upload: true,
        read_rate_limit_waits: readRateLimitWaits,
        additive_migrations_replayed_safely: true,
        large_matrix_packaged_cli_preview: preview,
        large_matrix_packaged_cli_submission: submitted,
        large_submission_request_replay_verified: true,
        large_submission_native_execution_verified: false,
        graded_results: results,
        download: downloaded,
        progress: execution.progress,
        trials,
      };
      await writeFile(
        join(input.output, 'verification.json'),
        JSON.stringify(evidence, null, 2) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
      console.log(
        JSON.stringify({
          evidence: join(input.output, 'verification.json'),
          files: manifest.files.length,
          manifest_sha256: hash,
        }),
      );
    } finally {
      if (servers) {
        await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      }
      store.close();
      await pool.$client.end();
    }
  },
  throughputFixture ? 7200000 : nativeFixture || savedFixture ? 900000 : 240000,
);
