import type { Command } from 'commander';
import type { z } from 'zod';
import { CliError } from '../errors.ts';
import {
  pricePageSchema,
  usagePageSchema,
  priceQuerySchema,
  usageQuerySchema,
} from '@malm/eval-contracts';
import type { accountOptionsSchema } from './account.schema.ts';
import { loadAccount } from './account.ts';
import { readApiJson } from './client.ts';
import { printResult, type OutputMode } from '../presentation.ts';

type AccountOptions = () => z.infer<typeof accountOptionsSchema>;
type Prices = (query: z.infer<typeof priceQuerySchema>) => Promise<z.infer<typeof pricePageSchema>>;
type UsageOptions = {
  since?: string;
  until?: string;
  execution?: string;
  limit: string;
  cursor?: string;
};

const searchParameters = (query: object) =>
  new URLSearchParams(
    Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]): [string, string] => [k, String(v)]),
  );

const registerPriceList = (models: Command, prices: Prices, mode: () => OutputMode) => {
  models
    .command('list')
    .description('List current direct-provider prices, in USD per token')
    .option('--provider <provider>', 'anthropic, openai or deepseek')
    .option('--limit <number>', 'Page size, 1–100', '25')
    .option('--cursor <id>', 'Continue with the returned page cursor')
    .action(async (raw: z.input<typeof priceQuerySchema>) => {
      const checked = priceQuerySchema.safeParse(raw);
      if (!checked.success) {
        throw new CliError({
          code: 'MODEL_FILTER_INVALID',
          message:
            'Choose a supported provider, a page size from 1 to 100 and a valid returned cursor.',
          hint: 'Run malm models list --help.',
        });
      }
      const result = await prices(checked.data);
      printResult(result, mode(), {
        title: 'Model prices · USD/token',
        fields: [
          ['Last successful check', result.last_success_at ?? 'Never'],
          ...result.items.map((item): [string, string] => [
            `${item.provider}/${item.model}`,
            `${item.rates.input} input · ${item.rates.output} output${item.time_dependent ? ' · time-dependent' : ''}`,
          ]),
          ['Next cursor', result.next_cursor ?? 'End'],
        ],
        next: result.next_cursor
          ? `Continue with malm models list --cursor ${result.next_cursor}.`
          : 'Run malm models show <provider/model> for one model’s rates.',
      });
    });
};

const registerPriceShow = (models: Command, prices: Prices, mode: () => OutputMode) => {
  models
    .command('show <model>')
    .description('Inspect exact provider/model pricing and source')
    .option('--version <id>', 'Read a retained price version from a usage record')
    .action(async (id: string, options: { version?: string }) => {
      const slash = id.indexOf('/');
      const query = priceQuerySchema.safeParse({
        provider: id.slice(0, slash),
        model: id.slice(slash + 1),
        limit: 1,
        version_id: options.version,
      });
      if (slash < 1 || !query.success) {
        throw new CliError({
          code: 'MODEL_ID_INVALID',
          message: 'Use provider/model, for example deepseek/deepseek-flash.',
          hint: 'List available IDs with malm models list.',
        });
      }
      const result = await prices(query.data);
      const item = result.items[0];
      if (!item) {
        throw new CliError({
          code: 'MODEL_PRICE_UNAVAILABLE',
          message: 'No stored price exists for this exact provider/model.',
          hint: 'Ask an operator to check catalog synchronization; no model call was made.',
        });
      }
      printResult({ ...result, items: [item] }, mode(), {
        title: `${id} · USD/token`,
        next: 'Run malm usage to see what this organization spent.',
        fields: [
          ...Object.entries(item.rates).map(([key, value]): [string, string] => [
            key,
            value ?? 'Unavailable',
          ]),
          ['Context rates', JSON.stringify(item.context_rates)],
          ['Time-dependent', String(item.time_dependent)],
          ['Last successful check', result.last_success_at ?? 'Never'],
          ['Source', item.source_url],
        ],
      });
    });
};

const usageQuery = (raw: UsageOptions) => {
  if (raw.cursor && (!raw.since || !raw.until)) {
    throw new CliError({
      code: 'USAGE_CURSOR_PERIOD_REQUIRED',
      message: 'Following a usage cursor requires the original --since and --until timestamps.',
      hint: 'Copy period.from and period.to from the previous response, and preserve its execution filter.',
    });
  }
  const now = new Date();
  const checked = usageQuerySchema.safeParse({
    from: raw.since ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    to: raw.until ?? now.toISOString(),
    execution_id: raw.execution,
    limit: raw.limit,
    cursor: raw.cursor,
  });
  if (!checked.success) {
    throw new CliError({
      code: 'USAGE_RANGE_INVALID',
      message:
        'Choose UTC ISO timestamps covering a positive interval of at most 31 days, a valid execution ID and a page size from 1 to 100.',
      hint: 'For example: malm usage --since 2026-11-01T00:00:00Z --until 2026-11-02T00:00:00Z.',
    });
  }
  return checked.data;
};

const usageFields = (result: z.infer<typeof usagePageSchema>): [string, string][] => [
  ['From (inclusive)', result.period.from],
  ['Until (exclusive)', result.period.to],
  ['Recorded calls', String(result.summary.calls)],
  ['Recorded input tokens (uncached)', String(result.summary.recorded_tokens.input)],
  ['Recorded output tokens', String(result.summary.recorded_tokens.output)],
  ['Incomplete calls', String(result.summary.incomplete_calls)],
  ['Unpriced calls', String(result.summary.unpriced_calls)],
  ['Cost (USD)', result.summary.cost_usd ?? 'Unavailable'],
  ['Coverage', result.summary.coverage],
  ...result.by_model.map((item): [string, string] => [
    `${item.provider}/${item.model}`,
    `${String(item.calls)} calls · $${item.cost_usd ?? 'unknown'} · ${item.coverage}`,
  ]),
  ['Next cursor', result.next_cursor ?? 'End'],
];

const registerUsage = (program: Command, account: AccountOptions, mode: () => OutputMode) => {
  program
    .command('usage')
    .description('Read organization AI usage; estimates are not invoices or credit balances')
    .option('--since <timestamp>', 'UTC ISO timestamp; default: start of current UTC month')
    .option('--until <timestamp>', 'Exclusive UTC ISO timestamp; default: now')
    .option('--execution <id>', 'Filter one execution')
    .option('--limit <number>', 'Call page size, 1–100', '25')
    .option('--cursor <id>', 'Next call page; preserve the same period and execution filter')
    .action(async (raw: UsageOptions) => {
      const query = usageQuery(raw);
      const selected = await loadAccount(account());
      const result = await readApiJson(
        selected.origin,
        selected.key,
        `/v1/orgs/${selected.identity.organization.id}/usage?${searchParameters(query).toString()}`,
        usagePageSchema,
        1024 * 1024,
      );
      printResult(result, mode(), {
        title: 'Organization AI usage',
        fields: usageFields(result),
        next: 'Use the returned period unchanged when requesting the next page. Estimates exclude unpriced calls; pending calls can include interrupted work.',
      });
    });
};

export const registerModelUsageCommands = (
  program: Command,
  account: AccountOptions,
  mode: () => OutputMode,
) => {
  const models = program
    .command('models')
    .description('Inspect catalog prices; listing does not enable execution');
  const prices: Prices = async (query) => {
    const selected = await loadAccount(account());
    return readApiJson(
      selected.origin,
      selected.key,
      `/v1/orgs/${selected.identity.organization.id}/models?${searchParameters(query).toString()}`,
      pricePageSchema,
      1024 * 1024,
    );
  };
  registerPriceList(models, prices, mode);
  registerPriceShow(models, prices, mode);
  registerUsage(program, account, mode);
};
