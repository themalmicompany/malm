import { check } from './checks.ts';
import type { z } from 'zod';
import { hasMarkdown, httpEvidence, isSuccess, sourceFor } from './probing/http.ts';
import type { usabilityInputSchema } from './usability.schema.ts';
import type { WebGradeCheck } from './schema/web-checks.schema.ts';

type UsabilityInput = z.infer<typeof usabilityInputSchema>;

export function createUsabilityChecks(input: UsabilityInput): WebGradeCheck[] {
  return [
    check(
      'page-response',
      'Page response',
      input.initial.contentType?.toLowerCase().includes('text/html') ? 'pass' : 'fail',
      'The final URL returns HTML.',
      'Return an HTML representation from the final URL.',
      [httpEvidence(input.initial, 'Final page response')],
    ),
    check(
      'page-title',
      'Page title',
      input.details.title ? 'pass' : 'fail',
      'The final HTML has a meaningful title.',
      'Add a meaningful <title> element.',
      [httpEvidence(input.initial, 'Final page HTML')],
    ),
    check(
      'page-description',
      'Page description',
      input.details.description ? 'pass' : 'fail',
      'The final HTML has a meaningful description.',
      'Add <meta name="description" content="…">.',
      [httpEvidence(input.initial, 'Final page HTML')],
    ),
    check(
      'declared-resource-retrieval',
      'Declared resource retrieval',
      input.declaredResults.length > 0 &&
        input.declaredResults.every(({ result }) => isSuccess(result))
        ? 'pass'
        : 'advisory',
      'Directly declared agent resources can be retrieved.',
      'Ensure declared resources return successful readable responses.',
      input.declaredResults.length > 0
        ? input.declaredResults.map(({ link, result }) =>
            sourceFor(result, input.finalUrl, link.url, link.relation),
          )
        : [httpEvidence(input.initial, 'No declared resources')],
    ),
    check(
      'markdown-content-negotiation',
      'Markdown content negotiation',
      hasMarkdown(input.markdownNegotiation) ? 'pass' : 'advisory',
      'The page responds with Markdown when requested.',
      'Offer text/markdown for agent requests when appropriate.',
      [
        sourceFor(
          input.markdownNegotiation,
          input.finalUrl,
          input.finalUrl,
          'Markdown negotiation',
        ),
      ],
    ),
    check(
      'bot-markdown-delivery',
      'Bot Markdown delivery',
      hasMarkdown(input.botMarkdown) ? 'pass' : 'advisory',
      'The page responds with Markdown to an agent user agent.',
      'Offer text/markdown to supported agent user agents when appropriate.',
      [sourceFor(input.botMarkdown, input.finalUrl, input.finalUrl, 'Bot Markdown delivery')],
    ),
  ];
}
