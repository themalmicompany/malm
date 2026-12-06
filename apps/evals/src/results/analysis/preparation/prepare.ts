import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { z } from 'zod';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { analysisPreparationSchema } from '@malm/eval-contracts';
import {
  analysisSourceIdentity,
  gradeSchema,
  automaticJudgmentStateSchema,
  judgeEvidenceManifestSchema,
  runRecordSchema,
  trialRecordSchema,
  evaluationTraceArtifactSchema,
  checkpointRecoveryEnvelopeSchema,
  evaluationResultsArtifactSchema,
  trialGradeVerdict,
} from '@malm/eval-contracts';
import { reader } from '../../../supervision/capture/files.ts';
import { scenarioResult } from '../../../grading/shared/scenario-result.ts';
import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import { harborTrajectorySchema } from '../../../evidence/harbor/schemas/trajectory.schema.ts';
import { toEvaluationTraceArtifact } from '../../artifacts/evaluation/evaluation-trace.ts';
import { prepareBundleAnalysis } from '../bundles/prepare.ts';
import { archiveAnalysisPacket } from '../input/archive.ts';
import { writeAnalysisFile } from '../storage.ts';
import { readDebrief } from '../../../evidence/debrief/read-debrief.ts';
import { credentialFile } from '../../../evidence/review/package-evidence.ts';
import { observationDocumentReferences } from './observation-documents.ts';

/** Project exactly the acknowledged attempts; retained bodies remain immutable and hash checked. */
export const prepareAnalysis = async (input: z.infer<typeof analysisPreparationSchema>) => {
  const identity = analysisSourceIdentity(input.source);
  const ready = 'kind' in input.source ? input.source : null;
  const status = 'kind' in input.source ? ('running' as const) : input.source.status;
  const projection = join(input.directory, 'projection');
  await mkdir(projection, { recursive: true, mode: 0o700 });
  const trials: z.infer<typeof evaluationResultsArtifactSchema>['execution']['trials'] = [];
  const documents: Array<{ trial_id: string; path: string; text: string; sha256: string }> = [];
  const omissions: string[] = [];
  let first: z.infer<typeof runRecordSchema> | undefined;
  for (const capture of input.trials) {
    const directory = join(input.directory, capture.directory);
    const inventory = capture.baseline?.files ?? capture.source.files;
    const attempt = capture.baseline?.attempt ?? capture.source.attempts[0];
    if (
      !attempt ||
      attempt.trial_id !== capture.entry.trial_id ||
      attempt.attempt !== capture.entry.attempt
    ) {
      throw new Error('Analysis source attempt differs from its frozen result entry.');
    }
    const files = await reader(directory, []);
    const read = async (path: string) => {
      const declared = inventory.find((file) => file.path === path);
      const body = declared && (await files.read(path));
      if (
        !declared ||
        !body ||
        body.length !== declared.bytes ||
        sha256(body) !== declared.sha256
      ) {
        throw new Error('Analysis source bytes differ from the acknowledged inventory.');
      }
      return body;
    };
    try {
      const execution = runRecordSchema.parse(
        parseJson((await read('execution.json')).toString('utf8')),
      );
      const trial = trialRecordSchema.parse(
        parseJson((await read(attempt.record)).toString('utf8')),
      );
      const expected = capture.entry;
      if (
        execution.execution_id !== identity.execution_id ||
        execution.evaluation_id !== identity.evaluation_id ||
        trial.execution_id !== execution.execution_id ||
        trial.trial_id !== expected.trial_id ||
        trial.attempt !== expected.attempt ||
        trial.scenario_id !== expected.scenario_id ||
        trial.coding_agent_index !== expected.coding_agent_index ||
        trial.repetition !== expected.repetition
      ) {
        throw new Error('Analysis native records belong to a different trial or attempt.');
      }
      first ??= execution;
      const scenario = input.config.scenarios.find((item) => item.id === trial.scenario_id);
      const agent = input.config.agents[trial.coding_agent_index];
      if (!scenario || !agent) {
        throw new Error('Analysis trial is outside its frozen configuration.');
      }
      const grade = attempt.grade
        ? gradeSchema.parse(parseJson((await read(attempt.grade)).toString('utf8')))
        : null;
      if (
        grade &&
        (grade.execution_id !== trial.execution_id ||
          grade.trial_id !== trial.trial_id ||
          canonicalJson(toJsonValue(grade.checks.requirements)).hash !==
            canonicalJson(toJsonValue(scenario.requirements)).hash)
      ) {
        throw new Error('Analysis grade differs from its original scenario.');
      }
      const head = capture.entry.grading_revision ?? capture.entry.grading;
      const gradeHash = attempt.grade
        ? inventory.find((file) => file.path === attempt.grade)?.sha256
        : null;
      if (head && head.grade_sha256 !== gradeHash) {
        throw new Error('Analysis did not select the acknowledged grading revision.');
      }
      if (grade) {
        for (const path of observationDocumentReferences(scenario, grade)) {
          if (
            !inventory.some((file) => file.path === path) ||
            credentialFile.test(basename(path))
          ) {
            omissions.push(trial.trial_id + ': controller observation receipt is unavailable.');
            continue;
          }
          const body = await read(path);
          documents.push({
            trial_id: trial.trial_id,
            path,
            text: body.toString('utf8'),
            sha256: sha256(body),
          });
        }
      }
      const verifiedVerdict = trialGradeVerdict(attempt, grade);
      if (head && head.verdict !== verifiedVerdict) {
        throw new Error('Analysis grade does not reproduce the acknowledged grading verdict.');
      }
      const result =
        head && head.verdict !== 'incomplete' && grade
          ? scenarioResult(grade.checks, grade.reviews)
          : trial.status === 'failed'
            ? ('error' as const)
            : ('not_graded' as const);
      let trace: z.infer<typeof evaluationTraceArtifactSchema> | undefined;
      if (attempt.recovery.envelope) {
        const envelope = checkpointRecoveryEnvelopeSchema.parse(
          parseJson((await read(attempt.recovery.envelope)).toString('utf8')),
        );
        if (
          envelope.execution_id !== trial.execution_id ||
          envelope.trial_id !== trial.trial_id ||
          envelope.attempt !== trial.attempt
        ) {
          throw new Error('Analysis recovery trace belongs to a different attempt.');
        }
        if (envelope.trace?.kind === 'public_trace') {
          trace = evaluationTraceArtifactSchema.parse(
            parseJson((await read(envelope.trace.file.path)).toString('utf8')),
          );
        }
      }
      if (attempt.judge_state) {
        const state = automaticJudgmentStateSchema.parse(
          parseJson((await read(attempt.judge_state.path)).toString('utf8')),
        );
        if (
          state.execution_id !== trial.execution_id ||
          state.trial_id !== trial.trial_id ||
          state.task_execution_id !== trial.harbor_trial_id
        ) {
          throw new Error('Analysis frozen review evidence belongs to another task execution.');
        }
        if (state.snapshot) {
          const path = join(state.snapshot.path, 'manifest.json');
          const manifestBody = await read(path);
          if (sha256(manifestBody) !== state.snapshot.sha256) {
            throw new Error('Frozen evidence manifest changed.');
          }
          const manifest = judgeEvidenceManifestSchema.parse(
            parseJson(manifestBody.toString('utf8')),
          );
          if (
            manifest.execution_id !== trial.execution_id ||
            manifest.trial_id !== trial.trial_id
          ) {
            throw new Error('Analysis document inventory belongs to another source.');
          }
          omissions.push(...manifest.limitations.map((text) => trial.trial_id + ': ' + text));
          for (const source of manifest.sources) {
            if (source.status !== 'available') {
              omissions.push(trial.trial_id + ': ' + source.reason);
              continue;
            }
            const body = await read(join(state.snapshot.path, source.path));
            if (sha256(body) !== source.sha256 || body.length !== source.bytes) {
              throw new Error('Frozen evidence source changed.');
            }
            if (source.role === 'trajectory') {
              const trajectory = harborTrajectorySchema.safeParse(parseJson(body.toString('utf8')));
              if (trajectory.success) {
                trace = toEvaluationTraceArtifact(trajectory.data, {
                  generatedAt: execution.created_at,
                  evaluationId: execution.evaluation_id,
                  executionId: trial.execution_id,
                  trialId: trial.trial_id,
                  attempt: trial.attempt,
                  scenarioId: trial.scenario_id,
                  complete: true,
                });
              }
            } else if (
              ['artifact', 'preparation', 'task'].includes(source.role) &&
              source.format !== 'binary' &&
              !credentialFile.test(basename(source.original.path))
            ) {
              documents.push({
                trial_id: trial.trial_id,
                path: source.original.path,
                text: body.toString('utf8'),
                sha256: source.sha256,
              });
            }
          }
        }
      }
      if (
        trace &&
        (trace.execution_id !== trial.execution_id ||
          trace.trial_id !== trial.trial_id ||
          trace.attempt !== trial.attempt ||
          trace.scenario_id !== trial.scenario_id)
      ) {
        throw new Error('Analysis trace differs from its exact source attempt.');
      }
      const path = `traces/${trial.trial_id}.json`;
      if (trace) {
        await mkdir(join(projection, 'traces'), { recursive: true });
        await writeAnalysisFile(join(projection, path), JSON.stringify(trace));
      }
      let feedback: z.infer<
        typeof evaluationResultsArtifactSchema
      >['execution']['trials'][number]['feedback'] = null;
      const debriefPath = join(
        dirname(attempt.record),
        'evidence/harbor',
        trial.trial_id + '__a' + String(trial.attempt),
        'steps/debrief/agent/trajectory.json',
      );
      if (inventory.some((file) => file.path === debriefPath)) {
        const parsed = harborTrajectorySchema.safeParse(
          parseJson((await read(debriefPath)).toString('utf8')),
        );
        if (parsed.success) {
          const debrief = readDebrief({
            status: 'available',
            path: debriefPath,
            data: parsed.data,
          });
          if (debrief.status === 'available' && debrief.data.interface_usage) {
            feedback = {
              attribution: 'agent_reported',
              interface_usage: debrief.data.interface_usage,
              friction: debrief.data.friction,
              helpful: debrief.data.helpful,
            };
          }
        }
      }
      if (!feedback) {
        omissions.push(trial.trial_id + ': readable retained agent feedback unavailable.');
      }
      trials.push({
        trial_id: trial.trial_id,
        attempt: trial.attempt,
        scenario_id: trial.scenario_id,
        repetition: trial.repetition,
        execution_status: trial.status,
        started_at: trial.started_at,
        finished_at: trial.finished_at,
        coding_agent: agent.kind,
        model: agent.model,
        auth_method: 'api-key' as const,
        result,
        grade_status: grade ? ('available' as const) : ('unavailable' as const),
        trace: trace ? { status: 'available' as const, path } : { status: 'unavailable' as const },
        findings:
          grade?.checks.findings.map(({ requirement_id, verdict, explanation }) => ({
            requirement_id,
            verdict,
            explanation,
          })) ?? [],
        reviews:
          grade?.reviews.map(
            ({
              expectation_id,
              grade: outcome,
              explanation,
              supporting_interaction,
              attribution,
              judgment,
            }) => ({
              expectation_id,
              grade: outcome,
              explanation,
              supporting_interaction,
              attribution,
              judgment: judgment
                ? {
                    judgment_id: judgment.judgment_id,
                    attempt_id: judgment.attempt_id,
                    sha256: judgment.sha256,
                  }
                : null,
            }),
          ) ?? [],
        limitations: grade?.limitations ?? [],
        feedback,
      });
    } finally {
      await files.close();
    }
  }
  if (!first || !trials.length) {
    throw new Error('No retained native evidence is available for analysis.');
  }
  for (const entry of input.unavailable) {
    const agent = input.config.agents[entry.coding_agent_index];
    if (!agent || entry.checkpoint) {
      throw new Error('Unavailable trial metadata is inconsistent.');
    }
    trials.push({
      trial_id: entry.trial_id,
      attempt: entry.attempt,
      scenario_id: entry.scenario_id,
      repetition: entry.repetition,
      execution_status: 'not_started',
      coding_agent: agent.kind,
      model: agent.model,
      auth_method: 'api-key',
      result: 'not_graded',
      grade_status: 'unavailable',
      trace: { status: 'unavailable' },
      findings: [],
      reviews: [],
      limitations: ['No native task checkpoint was retained.'],
      feedback: null,
    });
    omissions.push(
      entry.trial_id + ': no retained native checkpoint; outcome and behavior are not inferred.',
    );
  }
  const summary = (selected: typeof trials) =>
    summarizeScenarioResults(
      selected.map((trial) => ({ ...trial, execution_id: identity.execution_id })),
    );
  const artifact = evaluationResultsArtifactSchema.parse({
    schema_version: '0.4.0',
    generated_at: first.created_at,
    evaluation_id: identity.evaluation_id,
    report: 'report.html',
    execution: {
      execution_id: identity.execution_id,
      company: input.config.company,
      status: status === 'unknown' ? 'failed' : status,
      created_at: first.created_at,
      finished_at: first.finished_at ?? null,
      failure: null,
      finalization_errors: [],
      grading_errors: [],
      interface:
        input.config.interface.kind === 'mcp-stdio' || input.config.interface.kind === 'mcp-http'
          ? 'mcp'
          : input.config.interface.kind,
      candidate: { kind: first.candidate.kind, ...first.candidate.identity },
      summary: summary(trials),
      coding_agents: input.config.agents.map((agent) => ({
        coding_agent: agent.kind,
        model: agent.model,
        auth_method: 'api-key',
        summary: summary(
          trials.filter(
            (trial) => trial.coding_agent === agent.kind && trial.model === agent.model,
          ),
        ),
      })),
      scenarios: input.config.scenarios.map((scenario) => ({
        id: scenario.id,
        task: scenario.prompt,
      })),
      trials,
    },
  });
  await writeAnalysisFile(join(projection, 'results.json'), JSON.stringify(artifact));
  const prepared = await prepareBundleAnalysis([projection]);
  const packet = prepared.packet;
  packet.evaluation_id = identity.evaluation_id;
  packet.source_sha256 = input.source_sha256;
  if (ready) {
    const reasons = new Map<string, number>();
    for (const item of ready.selection.unavailable) {
      reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + 1);
    }
    const detail = [...reasons.entries()]
      .map(([reason, count]) => `${reason}: ${String(count)}`)
      .join(', ');
    packet.omissions.push(
      `Ready source: ${String(ready.selection.selected)} of ${String(ready.selection.total)} selected trials; ${String(ready.selection.total - ready.selection.selected)} not analyzed${detail ? ` (${detail})` : ''}.`,
    );
  }
  packet.omissions.push(
    ...omissions,
    'Only retained evidence is available. Uncaptured files and agent feedback are not inferred.',
  );
  packet.sources = [
    {
      execution_id: identity.execution_id,
      evaluation_id: identity.evaluation_id,
      interface: artifact.execution.interface,
      candidate: artifact.execution.candidate.name,
      source_sha256: input.source_sha256,
      grading_policy: ready
        ? 'Ready-trial selection of acknowledged cloud attempts and selected grading revisions at request time; coverage is partial and no regrading.'
        : 'Exact acknowledged cloud attempts and selected grading revisions; no regrading.',
    },
  ];
  packet.criteria = packet.observations.map((observation) => {
    const scenario = input.config.scenarios.find((item) => item.id === observation.scenario_id);
    return {
      trial_id: observation.trial_id,
      requirements: (scenario?.requirements ?? []).map((item) => parseJson(JSON.stringify(item))),
      expectations: (scenario?.expectations ?? []).map((item) => parseJson(JSON.stringify(item))),
    };
  });
  for (const [index, document] of documents.entries()) {
    const observation = packet.observations.find(
      (item) => item.source_trial_id === document.trial_id,
    );
    if (!observation) {
      throw new Error('Document has no exact analysis trial.');
    }
    const text = `Retained file: ${document.path}\n\n${document.text}`;
    const locator = `documents/file-${String(index)}.txt`;
    for (let offset = 0; offset < Math.max(1, text.length); offset += 3800) {
      packet.evidence.push({
        id: 'document-' + String(packet.evidence.length),
        trial_id: observation.trial_id,
        grade_id: null,
        kind: 'artifact',
        locator: locator + '/chars/' + String(offset),
        support: 'recorded_result',
        source_sha256: sha256(Buffer.from(text)),
        excerpt: text.slice(offset, offset + 3800),
        truncated: text.length > 3800,
      });
    }
  }
  for (const evidence of packet.evidence) {
    const observation = packet.observations.find((item) => item.trial_id === evidence.trial_id);
    const capture = input.trials.find(
      (item) => item.entry.trial_id === observation?.source_trial_id,
    );
    if (!capture?.entry.checkpoint) {
      if (
        input.unavailable.some((item) => item.trial_id === observation?.source_trial_id) &&
        evidence.kind === 'result'
      ) {
        continue;
      }
      throw new Error('Analysis citation has no immutable source attempt.');
    }
    const gradePath = capture.baseline?.attempt.grade ?? capture.source.attempts[0]?.grade;
    evidence.grade_id =
      gradePath
        ?.split('/')
        .at(-1)
        ?.replace(/\.json$/u, '') ?? null;
    evidence.origin = {
      org_id: identity.org_id,
      evaluation_id: identity.evaluation_id,
      execution_id: identity.execution_id,
      parent_request_id: identity.request_id,
      request_id: capture.source.request_id,
      trial_id: capture.entry.trial_id,
      attempt: capture.entry.attempt,
      checkpoint_sha256: capture.entry.checkpoint.sha256,
      grading_checkpoint_sha256: capture.entry.grading_revision?.checkpoint.sha256 ?? null,
    };
  }
  const archive = archiveAnalysisPacket(packet);
  const provenance = JSON.stringify({ source: input.source, trials: input.trials });
  const files = [
    ...archive.files,
    { path: 'sources/checkpoints.json', text: provenance },
    ...documents.map((file, index) => ({
      path: `documents/file-${String(index)}.txt`,
      text: `Retained file: ${file.path}\n\n${file.text}`,
    })),
  ];
  if (
    files.some((file) => Buffer.byteLength(file.text) > 32 * 1024 ** 2) ||
    files.length + 2 > 512 ||
    files.reduce(
      (total, file) => total + Buffer.byteLength(file.text),
      Buffer.byteLength(archive.text),
    ) >
      128 * 1024 ** 2
  ) {
    throw new Error(
      'Analysis evidence exceeds reviewer transport capacity. No files were silently dropped.',
    );
  }
  return { packet, ...archive, files, redact: prepared.redact };
};
