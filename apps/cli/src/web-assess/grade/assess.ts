import { createDiscoverabilityChecks, type GradeProbe } from './discoverability.ts';
import { htmlDetails, headerLinks } from './probing/html.ts';
import { isSuccess, request } from './probing/http.ts';
import { countGradeOutcomes } from './schema/core.schema.ts';
import { parseWebGradeReport, type WebGradeReport } from './schema/web-report.schema.ts';
import { createUsabilityChecks } from './usability.ts';

const USER_AGENT = 'malm-web-grade';
const BOT_USER_AGENT = 'GPTBot';

/** Make a local, uncached HTTP-only grade of one Web page. */
export async function assessWeb(requestedUrl: string): Promise<WebGradeReport> {
  const startedAt = new Date().toISOString();
  const initial = await request(requestedUrl, { accept: '*/*', 'user-agent': USER_AGENT });
  if (!isSuccess(initial)) {
    throw new Error(`Could not retrieve ${requestedUrl}`);
  }
  const finalUrl = initial.url;
  const origin = new URL(finalUrl).origin;
  const details = htmlDetails(initial.body);
  const resolve = (path: string): string => new URL(path, finalUrl).toString();
  const declared = [...details.links, ...headerLinks(initial.linkHeader)].flatMap((link) => {
    const relations = link.relation.split(/\s+/u);
    const isAgentResource =
      relations.some((relation) =>
        ['ard', 'service-desc', 'api-catalog', 'mcp', 'agent-card'].includes(relation),
      ) ||
      (relations.includes('alternate') && link.type === 'text/markdown');
    if (!isAgentResource) {
      return [];
    }
    const url = resolve(link.url);
    return new URL(url).origin === origin ? [{ ...link, url }] : [];
  });
  const declaredFor = (relations: string[]): string[] =>
    declared
      .filter((link) =>
        link.relation.split(/\s+/u).some((relation) => relations.includes(relation)),
      )
      .map((link) => link.url);
  const probe = (
    url: string,
    headers: Record<string, string> = { accept: '*/*', 'user-agent': USER_AGENT },
  ) => request(url, headers, origin);
  const firstProbe = async (urls: string[]): Promise<GradeProbe> => {
    for (const url of urls) {
      const result = await probe(url);
      if (isSuccess(result)) {
        return { url, result };
      }
    }
    const url = urls[0];
    if (!url) {
      throw new TypeError('Expected a probe URL');
    }
    return { url, result: await probe(url) };
  };

  const robotsUrl = resolve('/robots.txt');
  const robots = await probe(robotsUrl);
  const ard = await firstProbe([...declaredFor(['ard']), resolve('/.well-known/ard.json')]);
  const guide = await firstProbe([
    resolve('/llms.txt'),
    ...declared
      .filter(
        (link) =>
          link.relation.split(/\s+/u).includes('alternate') && link.type === 'text/markdown',
      )
      .map((link) => link.url),
  ]);
  const pricing = await firstProbe([resolve('/pricing.md')]);
  const auth = await firstProbe([resolve('/auth.md')]);
  const openapi = await firstProbe([
    ...declaredFor(['service-desc']),
    resolve('/openapi.json'),
    resolve('/api/openapi.yaml'),
  ]);
  const catalog = await firstProbe([
    ...declaredFor(['api-catalog']),
    resolve('/.well-known/api-catalog'),
  ]);
  const mcp = await firstProbe([...declaredFor(['mcp']), resolve('/.well-known/mcp')]);
  const a2a = await firstProbe([
    ...declaredFor(['agent-card']),
    resolve('/.well-known/agent-card.json'),
  ]);
  const declaredResults = await Promise.all(
    declared.map(async (link) => ({ link, result: await probe(link.url) })),
  );
  const markdownNegotiation = await probe(finalUrl, {
    accept: 'text/markdown',
    'user-agent': USER_AGENT,
  });
  const botMarkdown = await probe(finalUrl, { accept: '*/*', 'user-agent': BOT_USER_AGENT });
  const discoverability = createDiscoverabilityChecks({
    finalUrl,
    robotsUrl,
    robots,
    ard,
    guide,
    pricing,
    auth,
    openapi,
    catalog,
    mcp,
    a2a,
  });
  const usability = createUsabilityChecks({
    initial,
    finalUrl,
    details,
    declaredResults,
    markdownNegotiation,
    botMarkdown,
  });
  const categories = [
    {
      id: 'discoverability' as const,
      question: 'Can an agent find published machine-readable resources?',
      checks: discoverability,
    },
    {
      id: 'usability' as const,
      question: 'Can an agent retrieve and understand the page and resources it finds?',
      checks: usability,
    },
  ].map((category) => ({
    ...category,
    summary: countGradeOutcomes(category.checks.map(({ outcome }) => outcome)),
  }));
  return parseWebGradeReport({
    schema_version: '1.0.0',
    kind: 'web',
    grader: { name: 'malm', version: '0.0.0' },
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    scope: {
      source: 'local-http',
      cache: 'none',
      rendering: 'http-response-only',
      crawling: 'none',
    },
    target: { requested_url: requestedUrl, final_url: finalUrl, origin },
    summary: countGradeOutcomes(
      categories.flatMap(({ checks }) => checks.map(({ outcome }) => outcome)),
    ),
    categories,
  });
}
