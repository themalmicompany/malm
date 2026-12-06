import { parseJson, type JsonValue } from '@malm/contracts';
import type { z } from 'zod';

import { check } from './checks.ts';
import { declaredLinkEvidence, isSuccess, sourceFor, type ProbeResult } from './probing/http.ts';
import type { gradeProbeSchema, discoverabilityInputSchema } from './discoverability.schema.ts';
import type { WebGradeCheck } from './schema/web-checks.schema.ts';
import type { WebGradeEvidence } from './schema/web-evidence.schema.ts';

export type GradeProbe = z.infer<typeof gradeProbeSchema>;

type DiscoverabilityInput = z.infer<typeof discoverabilityInputSchema>;

function markdownLinks(markdown: string, baseUrl: string): string[] {
  return Array.from(markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu), (match) => {
    const target = match[1];
    return target ? new URL(target, baseUrl).toString() : baseUrl;
  });
}

function hasArdEntries(value: JsonValue): boolean {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('entries' in value)
  ) {
    return false;
  }
  return Array.isArray(value['entries']);
}

function hasValidArd(probe: GradeProbe): boolean {
  if (!isSuccess(probe.result)) {
    return false;
  }
  try {
    return hasArdEntries(parseJson(probe.result.body));
  } catch {
    return false;
  }
}

function robotsEvidence(
  robots: ProbeResult,
  finalUrl: string,
  robotsUrl: string,
): WebGradeEvidence[] {
  if (!isSuccess(robots)) {
    return [declaredLinkEvidence(finalUrl, robotsUrl, 'robots')];
  }
  return [
    'GPTBot',
    'OAI-SearchBot',
    'ChatGPT-User',
    'ClaudeBot',
    'Google-Extended',
    'PerplexityBot',
    'Applebot-Extended',
  ].map((crawler) => ({
    kind: 'robots-policy',
    summary: `${crawler} policy`,
    url: robots.url,
    crawler,
    directives: robots.body
      .split(/\r?\n/)
      .filter((line) => /^(allow|disallow):/iu.test(line.trim()))
      .map((line) => (line.trim().toLowerCase().startsWith('allow:') ? 'allow' : 'disallow')),
  }));
}

export function createDiscoverabilityChecks(input: DiscoverabilityInput): WebGradeCheck[] {
  const guideMarkdown = isSuccess(input.guide.result)
    ? markdownLinks(input.guide.result.body, input.guide.url)
    : [];
  const ardValid = hasValidArd(input.ard);
  return [
    check(
      'robots-policy',
      'AI crawler policy',
      isSuccess(input.robots) ? 'pass' : 'advisory',
      'Publishes crawler directives for known agent user agents.',
      'Publish /robots.txt with crawler directives.',
      robotsEvidence(input.robots, input.finalUrl, input.robotsUrl),
    ),
    check(
      'ard-manifest',
      'ARD manifest',
      ardValid ? 'pass' : 'advisory',
      'Publishes a retrievable ARD manifest with entries.',
      'Publish .well-known/ard.json or declare rel="ard".',
      [sourceFor(input.ard.result, input.finalUrl, input.ard.url, 'ard')],
    ),
    check(
      'agent-guide',
      'Agent guide',
      isSuccess(input.guide.result) ? 'pass' : 'advisory',
      'Provides a Markdown guide for agents.',
      'Publish /llms.txt or declare a Markdown alternate.',
      [sourceFor(input.guide.result, input.finalUrl, input.guide.url, 'agent guide')],
    ),
    check(
      'modular-agent-guide',
      'Modular agent guide',
      guideMarkdown.length > 0 ? 'pass' : 'advisory',
      'Links the agent guide to further machine-readable documents.',
      'Link focused Markdown documents from the agent guide.',
      [sourceFor(input.guide.result, input.finalUrl, input.guide.url, 'agent guide')],
    ),
    check(
      'pricing-documentation',
      'Pricing documentation',
      isSuccess(input.pricing.result) ? 'pass' : 'advisory',
      'Provides machine-readable pricing documentation.',
      'Publish /pricing.md.',
      [sourceFor(input.pricing.result, input.finalUrl, input.pricing.url, 'pricing')],
    ),
    check(
      'authentication-documentation',
      'Authentication documentation',
      isSuccess(input.auth.result) ? 'pass' : 'advisory',
      'Provides machine-readable authentication documentation.',
      'Publish /auth.md.',
      [sourceFor(input.auth.result, input.finalUrl, input.auth.url, 'authentication')],
    ),
    check(
      'openapi-specification',
      'API specification',
      isSuccess(input.openapi.result) ? 'pass' : 'advisory',
      'Publishes an API specification at a conventional or declared location.',
      'Publish OpenAPI at /openapi.json or declare it.',
      [sourceFor(input.openapi.result, input.finalUrl, input.openapi.url, 'OpenAPI')],
    ),
    check(
      'api-catalog',
      'API catalog',
      isSuccess(input.catalog.result) ? 'pass' : 'advisory',
      'Publishes an API catalog.',
      'Publish /.well-known/api-catalog.',
      [sourceFor(input.catalog.result, input.finalUrl, input.catalog.url, 'API catalog')],
    ),
    check(
      'mcp-discovery',
      'MCP discovery',
      isSuccess(input.mcp.result) ? 'pass' : 'advisory',
      'Publishes an MCP discovery document.',
      'Publish /.well-known/mcp.',
      [sourceFor(input.mcp.result, input.finalUrl, input.mcp.url, 'MCP discovery')],
    ),
    check(
      'a2a-discovery',
      'A2A discovery',
      isSuccess(input.a2a.result) ? 'pass' : 'advisory',
      'Publishes an A2A agent card.',
      'Publish /.well-known/agent-card.json.',
      [sourceFor(input.a2a.result, input.finalUrl, input.a2a.url, 'A2A discovery')],
    ),
  ];
}
