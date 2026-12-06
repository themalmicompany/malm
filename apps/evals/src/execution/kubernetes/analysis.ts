import { readFile, readdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  analysisPreparationSchema,
  analysisExecutionSchema,
  analysisCheckpointSchema,
  analysisSourceIdentity,
  analystSettings,
  savedAnalysisSchema,
  controllerExecutionSummarySchema,
} from '@malm/eval-contracts';
import { prepareAnalysis } from '../../results/analysis/preparation/prepare.ts';
import {
  analyzeBundleEvidence,
  bundleEvidenceFiles,
} from '../../results/analysis/bundles/analyze.ts';
import { writeAnalysisFile } from '../../results/analysis/storage.ts';
import { executeKubernetesReview } from '../review/kubernetes/execute.ts';
import { readRuntimeImages, selectRuntimeImage } from '../../preparation/runtime/runtime-images.ts';
import { reviewRuntimeRecipe } from '../review/runtime/prepare-runtime.ts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { boundedRuntimeScope } from './bounded-scope.ts';
import { childPodGreeting, isCredentialFreeChild } from './child-profile.ts';

try {
  const uid = process.getuid?.();
  if (!isCredentialFreeChild(uid, Object.keys(process.env))) {
    throw new Error('Analysis requires its credential-free unprivileged runtime.');
  }
  const preparing = process.argv[1]?.endsWith('/controller-analysis-prepare.js') === true;
  const pod = process.env['MALM_CHILD_POD'] === '1';
  let podProfile: 'offline' | 'online' = 'offline';
  if (pod) {
    // The controller verifies the policy and the node pid limit; the child proves its
    // cgroup rule and either the absence of a token (offline) or its own projected one.
    const greeting = await childPodGreeting({
      module: import.meta.url,
      uid,
      env: process.env,
      profiles: ['offline', 'online'],
    });
    podProfile = greeting.profile === 'online' ? 'online' : 'offline';
    process.stdout.write(greeting.greeting + '\n');
  } else {
    await boundedRuntimeScope();
  }
  const text = await readBoundedStdin(4 * 1024 ** 2, 'Analysis invocation exceeds its bound.');
  const raw = parseJson(text);
  const input = preparing
    ? analysisPreparationSchema.parse(raw)
    : analysisExecutionSchema.parse(raw);
  const offline = preparing || ('recovery' in input && input.recovery !== undefined);
  if (pod && (podProfile === 'offline') !== offline) {
    // Preparation and recovery read retained evidence without Kubernetes access; only
    // the fresh analyst gets its own projected token for its granted reviewer pod.
    throw new Error('Analysis profile differs from its preparation or recovery state.');
  }
  if (!pod && offline) {
    if (
      (await readFile('/proc/self/net/dev', 'utf8'))
        .split('\n')
        .some((line) => line.includes(':') && line.split(':')[0]?.trim() !== 'lo')
    ) {
      throw new Error('Analysis preparation and recovery require the offline profile.');
    }
  }
  const reviewer = input.config.agents[input.reviewer_index];
  if (!reviewer) {
    throw new Error('The analyst is absent from the frozen configuration.');
  }
  const settings = analystSettings(reviewer, reviewer.kind === 'codex' ? 'high' : null);
  const identity = analysisSourceIdentity(input.source);
  if (settings.sha256 !== input.settings_sha256 || identity.sha256 !== input.source_sha256) {
    throw new Error('Analysis source/settings differ from the pinned runtime.');
  }
  const prepared = await prepareAnalysis({ ...input, protocol: 'analysis_prepare_v1' });
  const fingerprint = canonicalJson(
    toJsonValue({
      packet: prepared.packet,
      files: prepared.files.map((file) => ({
        path: file.path,
        sha256: sha256(Buffer.from(file.text)),
      })),
    }),
  ).hash;
  if (input.protocol === 'analysis_prepare_v1') {
    const evidence = bundleEvidenceFiles(prepared);
    await writeAnalysisFile(
      join(input.directory, 'prepared.json'),
      JSON.stringify({
        input_sha256: fingerprint,
        evidence_bytes: evidence.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0),
        evidence_files: evidence.length,
      }),
    );
  } else {
    if (input.input_sha256 !== fingerprint) {
      throw new Error('Frozen analysis evidence changed before launch.');
    }
    const stop = new AbortController();
    process.once('SIGTERM', () => {
      stop.abort();
    });
    process.once('SIGINT', () => {
      stop.abort();
    });
    if (
      input.recovery &&
      (await readdir(input.directory)).filter((name) => name.startsWith('recovered-')).length >= 64
    ) {
      throw new Error('Offline recovery spool is full; retain original output.');
    }
    const destination = input.recovery
      ? join(await mkdtemp(join(input.directory, 'recovered-')), 'report')
      : join(input.directory, 'output');
    const result = await analyzeBundleEvidence(prepared, reviewer, input.model_nonce, destination, {
      analysisId: input.analysis_id,
      ...('kind' in input.source
        ? {}
        : { executionSummary: controllerExecutionSummarySchema.strip().parse(input.source) }),
      signal: stop.signal,
      prepareRuntime: async () => {
        const recipe = await reviewRuntimeRecipe(reviewer);
        const catalog = await readRuntimeImages();
        const image = selectRuntimeImage(catalog.images, 'judge', [
          `${reviewer.kind}@${recipe.clientVersion}`,
        ]);
        if (
          image.reference !== recipe.image ||
          !input.placement.intent.image.endsWith('@' + image.image_id)
        ) {
          throw new Error('Analysis requires its sealed reviewer image/catalog.');
        }
        return {
          image_id: image.image_id,
          client_version: recipe.clientVersion,
          rewardkit_version: '0.2.3',
        };
      },
      execute: (job) =>
        executeKubernetesReview(
          { ...job, forwardedModel: { base_url: input.model_base_url } },
          {
            directory: input.directory,
            python: input.python,
            placement: input.placement,
            ...(input.recovery ? { recovery: input.recovery } : {}),
          },
        ),
    });
    if (result.recovery_required) {
      throw new Error('Analysis transport/capture is uncertain. Preserve its original pod.');
    }
    const record = savedAnalysisSchema.parse(
      parseJson(await readFile(join(destination, 'analysis.json'), 'utf8')),
    );
    const inventory = [];
    for (const path of [
      'analysis.json',
      'report.html',
      ...(
        await readdir(join(destination, 'analysis', input.analysis_id, 'evidence'), {
          recursive: true,
          withFileTypes: true,
        })
      )
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(destination.length + 1)),
    ]) {
      const body = await readFile(join(destination, path));
      if (body.includes(Buffer.from(input.model_nonce))) {
        throw new Error('Analysis output contains its forwarding nonce.');
      }
      inventory.push({ path, bytes: body.length, sha256: sha256(body) });
    }
    const manifest = analysisCheckpointSchema.parse({
      protocol: 'evaluation_analysis_v1',
      org_id: identity.org_id,
      evaluation_id: identity.evaluation_id,
      execution_id: identity.execution_id,
      analysis_id: input.analysis_id,
      source_request_id: identity.request_id,
      source_sha256: input.source_sha256,
      input_sha256: input.input_sha256,
      settings_sha256: settings.sha256,
      status: record.status,
      files: inventory,
    });
    await writeAnalysisFile(
      join(input.directory, 'analysis-output.json'),
      JSON.stringify({ directory: destination, manifest }),
    );
  }
  process.stdout.write(JSON.stringify({ ok: true }) + '\n');
} catch {
  process.stderr.write(JSON.stringify({ error: 'CONTROLLER_ANALYSIS_FAILED' }) + '\n');
  process.exitCode = 1;
}
