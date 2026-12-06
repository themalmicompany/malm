import { describe, expect, test } from 'vitest';
import {
  bundledPriceSnapshot,
  normalizePrices,
  publicPriceRates,
  publicContextRates,
} from './prices.ts';
import { modelPriceSyncSchema } from './prices.schema.ts';
import { costRates, supportsPeakEstimate } from './metering.ts';
import { usageQuerySchema } from '@malm/eval-contracts';

const entry = (provider: string, rate = 0.000001) => ({
  litellm_provider: provider,
  mode: 'chat',
  input_cost_per_token: rate,
  output_cost_per_token: rate * 2,
});
export const priceFixture = () => ({
  claude: entry('anthropic'),
  gpt: entry('openai'),
  flash: entry('deepseek'),
});

describe('model pricing contracts', () => {
  test('ships a validated pinned catalog that has stable pinned fingerprints', () => {
    const snapshot = bundledPriceSnapshot();
    expect(snapshot.revision).toMatch(/^[a-f0-9]{40}$/u);
    expect([...new Set(snapshot.items.map(({ provider }) => provider))].sort()).toStrictEqual([
      'anthropic',
      'deepseek',
      'openai',
    ]);
    expect(new Set(snapshot.items.map(({ provider, model }) => `${provider}/${model}`)).size).toBe(
      snapshot.items.length,
    );
    for (const item of snapshot.items) {
      expect(item.rates['input_cost_per_token']).toBeDefined();
      expect(item.rates['output_cost_per_token']).toBeDefined();
    }
    expect(
      Object.fromEntries(snapshot.items.slice(0, 3).map((item) => [item.model, item.fingerprint])),
    ).toStrictEqual({
      'claude-haiku-4-5-20251001':
        'da7458ee7af10801b176115f7f76e4cb0a4268ab92da60c977c6a1f1c7c5cadf',
      'claude-haiku-4-5': 'da7458ee7af10801b176115f7f76e4cb0a4268ab92da60c977c6a1f1c7c5cadf',
      'claude-sonnet-4-5': '3dc73fb9891c9a5c4dec51de419e34f5a65aafc2e5877513b86dc59e61aa8b32',
    });
    expect(normalizePrices(priceFixture()).map(({ fingerprint }) => fingerprint)).toStrictEqual(
      Array(3).fill('0cfd99b0694e9773ce7c47f740e100ae8f29929f133cf71afc6fe60b6ae957e3'),
    );
  });
  test('time-dependent policy changes version the catalog and unsafe ceilings remain unpriced', () => {
    const a = normalizePrices({
      ...priceFixture(),
      flash: { ...entry('deepseek'), off_peak_pricing: { input_cost_per_token: 0.0000005 } },
    });
    const b = normalizePrices({
      ...priceFixture(),
      flash: { ...entry('deepseek'), off_peak_pricing: { input_cost_per_token: 0.0000004 } },
    });
    expect(a.at(-1)?.fingerprint).not.toBe(b.at(-1)?.fingerprint);
    expect(
      supportsPeakEstimate(
        { off_peak_pricing: { input_cost_per_token: 0.0000005 } },
        { input_cost_per_token: '0.000001' },
      ),
    ).toBe(true);
    expect(
      supportsPeakEstimate(
        { off_peak_pricing: { input_cost_per_token: 0.000009 } },
        { input_cost_per_token: '0.000001' },
      ),
    ).toBe(false);
    expect(supportsPeakEstimate({}, {})).toBe(false);
  });
  test('normalizes only direct providers with explicit prices and prefers exact wire IDs', () => {
    const raw = {
      ...priceFixture(),
      'deepseek/flash': entry('deepseek', 99),
      third: entry('bedrock'),
      unknown: { litellm_provider: 'openai', mode: 'chat' },
    };
    const result = normalizePrices(raw);
    expect(
      result.map(({ provider, model, rates, time_dependent, source_entry }) => ({
        provider,
        model,
        rates,
        time_dependent,
        source_entry,
      })),
    ).toStrictEqual(
      Object.entries(priceFixture()).map(([model, source]) => ({
        provider: source.litellm_provider,
        model,
        rates: { input_cost_per_token: '0.000001', output_cost_per_token: '0.000002' },
        time_dependent: false,
        source_entry: { ...source, source_model_key: model },
      })),
    );
    expect(() => normalizePrices({ ...priceFixture(), gpt: entry('openai', -1) })).toThrow(
      'Invalid model price',
    );
    expect(() => normalizePrices({ gpt: entry('openai') })).toThrow('lacks a supported provider');
  });
  test('selects context rates and never assumes missing cached-token prices are zero', () => {
    const rates = {
      input_cost_per_token: '0.000001',
      output_cost_per_token: '0.000002',
      input_cost_per_token_above_200k_tokens: '0.000003',
    };
    expect(
      costRates(rates, {
        input: 200001,
        output: 4,
        cache_read: 1,
        cache_write: 0,
        cache_write_1h: 0,
      }),
    ).toStrictEqual([
      { count: 200001, rate: '0.000003' },
      { count: 4, rate: '0.000002' },
      { count: 1, rate: null },
      { count: 0, rate: '0' },
      { count: 0, rate: '0' },
    ]);
    expect(publicPriceRates(rates)).toStrictEqual({
      input: '0.000001',
      output: '0.000002',
      cache_read: null,
      cache_write: null,
      cache_write_1h: null,
    });
    expect(publicContextRates(rates)).toStrictEqual([
      {
        above_tokens: 200000,
        rates: {
          input: '0.000003',
          output: '0.000002',
          cache_read: null,
          cache_write: null,
          cache_write_1h: null,
        },
      },
    ]);
  });
  test('parses the price sync setting with off mapped to the bundled catalog', () => {
    expect(modelPriceSyncSchema.parse(undefined)).toBe('online');
    expect(modelPriceSyncSchema.parse('')).toBe('online');
    expect(modelPriceSyncSchema.parse('on')).toBe('online');
    expect(modelPriceSyncSchema.parse('off')).toBe('bundled');
    expect(() => modelPriceSyncSchema.parse('sometimes')).toThrow();
  });
  test('requires bounded UTC half-open periods', () => {
    const valid = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' };
    expect(usageQuerySchema.parse(valid)).toStrictEqual({ ...valid, limit: 25 });
    expect(usageQuerySchema.safeParse({ ...valid, to: valid.from }).success).toBe(false);
    expect(usageQuerySchema.safeParse({ ...valid, to: '2027-01-01T00:00:00Z' }).success).toBe(
      false,
    );
  });
});
