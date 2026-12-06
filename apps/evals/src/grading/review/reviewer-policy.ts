import { evalAgentSchema, type EvalAgent } from '@malm/eval-contracts';
import type { ReviewSelectionOptions, ReviewerChoice } from './review-options.schema.ts';

const defaults = {
  codex: 'gpt-6.1-sol',
  claude: 'claude-opus-5-5',
  opencode: 'deepseek/deepseek-v4-pro',
};

/** Review models are independent of the task matrix; credentials retain their configured billing method. */
export const selectReviewers = (
  configured: EvalAgent[],
  task: EvalAgent,
  options: ReviewSelectionOptions,
): ReviewerChoice[] => {
  const access = [...configured];
  for (const entry of configured) {
    if (entry.kind !== 'opencode') {
      continue;
    }
    const provider = entry.model.split('/')[0];
    const client = provider === 'openai' ? 'codex' : provider === 'anthropic' ? 'claude' : null;
    if (client && !configured.some((item) => item.kind === client)) {
      access.push(
        evalAgentSchema.parse({
          kind: client,
          model: entry.model.slice(entry.model.indexOf('/') + 1),
          auth: entry.auth,
        }),
      );
    }
  }
  const choice = (reviewer: EvalAgent, source: ReviewerChoice['source']): ReviewerChoice => ({
    reviewer,
    source,
    reasoning_effort:
      reviewer.kind === 'codex' && reviewer.model === defaults.codex ? 'high' : null,
  });
  const credential = (entries: EvalAgent[]) => {
    const distinct = new Map(entries.map((entry) => [JSON.stringify(entry.auth), entry]));
    if (distinct.size > 1) {
      throw new Error(
        'Multiple authentication bindings match this review provider. Select an unambiguous evaluation configuration.',
      );
    }
    return distinct.values().next().value;
  };
  if (options.codingAgent || options.model) {
    const candidates = access.filter((entry) =>
      options.codingAgent
        ? entry.kind === options.codingAgent
        : entry.model === options.model || defaults[entry.kind] === options.model,
    );
    const exact = candidates.filter((entry) => entry.model === options.model);
    const entries = exact.length ? exact : candidates;
    const clients = new Set(entries.map((entry) => entry.kind));
    const selected = credential(entries);
    if (!selected || clients.size !== 1) {
      throw new Error(
        'Select --coding-agent codex, claude or opencode with configured authentication. A model override does not require adding it to the task matrix.',
      );
    }
    const model =
      options.model ??
      (selected.kind === 'opencode' && !selected.model.startsWith('deepseek/')
        ? selected.model
        : defaults[selected.kind]);
    if (selected.kind === 'opencode' && model.split('/')[0] !== selected.model.split('/')[0]) {
      throw new Error('An OpenCode review override must use the configured credential provider.');
    }
    return [choice({ ...selected, model }, 'explicit')];
  }
  const choices: ReviewerChoice[] = [];
  for (const client of ['codex', 'claude', 'opencode'] as const) {
    const entry = credential(
      access.filter(
        (item) =>
          item.kind === client && (client !== 'opencode' || item.model.startsWith('deepseek/')),
      ),
    );
    if (entry) {
      choices.push(choice({ ...entry, model: defaults[client] }, 'default'));
    }
  }
  choices.push(choice(task, 'task-model'));
  return choices.filter(
    (entry, index) =>
      choices.findIndex(
        (other) => JSON.stringify(other.reviewer) === JSON.stringify(entry.reviewer),
      ) === index,
  );
};

export const reviewConcurrency = (choices: ReviewerChoice[][], configured: number) =>
  Math.min(configured, choices.length);
