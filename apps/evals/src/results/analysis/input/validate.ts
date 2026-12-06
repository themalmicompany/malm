import { type RuntimeValue } from '@malm/contracts';
import {
  analystOutputSchema,
  analystResponseSchema,
  type AnalysisEvidence,
  type AnalysisFact,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { analysisPacketSchema } from './packet.schema.ts';
import { buildAnalysisFacts } from './facts.ts';
import { analysisHash } from '../settings.ts';

const unique = (values: string[], label: string) => {
  if (new Set(values).size !== values.length) {
    throw new Error(`Duplicate ${label}.`);
  }
};

/** Resolve every model reference against the frozen catalog; metrics are never model supplied. */
export const validateAnalysis = (
  value: RuntimeValue,
  catalog: { trial_ids: string[]; facts: AnalysisFact[]; evidence: AnalysisEvidence[] },
) => {
  const output = analystOutputSchema.parse(value);
  unique(
    output.findings.map((finding) => finding.id),
    'finding ID',
  );
  unique(
    output.recommendations.map((recommendation) => recommendation.id),
    'recommendation ID',
  );
  for (const finding of output.findings) {
    if (
      /^(?:completion varies(?: between trials)?|results are mixed|some trials failed|performance varies)[.!]?$/iu.test(
        finding.title.trim(),
      )
    ) {
      throw new Error(
        'A finding must name a specific observed behavior, not summarize execution status.',
      );
    }
    unique(finding.trial_ids, 'trial reference');
    unique(finding.evidence_ids, 'evidence reference');
    unique(finding.fact_ids, 'fact reference');
    if (finding.trial_ids.some((id) => !catalog.trial_ids.includes(id))) {
      throw new Error('A finding references an unknown trial.');
    }
    const evidence = finding.evidence_ids.map((id) =>
      catalog.evidence.find((entry) => entry.id === id),
    );
    if (evidence.some((entry) => !entry || !finding.trial_ids.includes(entry.trial_id))) {
      throw new Error('A finding references missing or out-of-scope evidence.');
    }
    if (evidence.every((entry) => entry?.kind === 'result')) {
      throw new Error('Outcome-only summaries are not insights; cite specific behavior.');
    }
    if (!evidence.some((entry) => entry?.support === finding.support)) {
      throw new Error('The claimed support is not present in the cited evidence.');
    }
    for (const id of finding.fact_ids) {
      const fact = catalog.facts.find((entry) => entry.id === id);
      if (
        !fact ||
        JSON.stringify([...finding.trial_ids].sort()) !== JSON.stringify(fact.trial_ids)
      ) {
        throw new Error('A finding references a missing fact or the wrong numerical scope.');
      }
    }
    if (finding.trial_ids.some((id) => !evidence.some((entry) => entry?.trial_id === id))) {
      throw new Error('Every supporting trial needs cited evidence.');
    }
  }
  for (const recommendation of output.recommendations) {
    unique(recommendation.finding_ids, 'finding reference');
    if (
      recommendation.finding_ids.some((id) => !output.findings.some((finding) => finding.id === id))
    ) {
      throw new Error('A recommendation references an unknown finding.');
    }
  }
  return output;
};

/** The model selects evidence, while code owns every displayed linked-trial outcome count. */
export const finalizeAnalysis = (
  value: RuntimeValue,
  catalog: Pick<
    z.infer<typeof analysisPacketSchema>,
    'trial_ids' | 'facts' | 'evidence' | 'observations'
  >,
) => {
  const raw = analystResponseSchema.parse(value);
  const response = validateAnalysis(
    {
      ...raw,
      findings: raw.findings.map((finding) => ({
        ...finding,
        trial_ids: [
          ...new Set(
            finding.evidence_ids.map((id) => {
              const evidence = catalog.evidence.find((entry) => entry.id === id);
              if (!evidence) {
                throw new Error('A finding references missing evidence.');
              }
              return evidence.trial_id;
            }),
          ),
        ],
      })),
    },
    catalog,
  );
  const facts = [...catalog.facts];
  const findings = response.findings.map((finding) => {
    const selected = catalog.observations.filter((entry) =>
      finding.trial_ids.includes(entry.trial_id),
    );
    const linked = buildAnalysisFacts(selected)
      .filter((fact) => fact.id.startsWith('fact-0-') && fact.count > 0)
      .map((fact) => ({
        ...fact,
        id: `linked-${analysisHash(finding.id).slice(0, 12)}-${fact.outcome}`,
        label: fact.label.replace('All trials:', 'Linked evidence trials:'),
      }));
    facts.push(...linked);
    return { ...finding, fact_ids: linked.map((fact) => fact.id) };
  });
  const output = validateAnalysis({ ...response, findings }, { ...catalog, facts });
  return { output, facts };
};
