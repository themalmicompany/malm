import { expect, test } from 'vitest';
import { createDiagnosticRedactor } from './diagnostic-redactor.ts';

test('structured redaction preserves JSON and research prose while removing credentials', () => {
  const content = 'Token count and credential handling; hash: ' + 'a'.repeat(64);
  const input = {
    content,
    nested: {
      access_token: { value: 'private' },
      api_key: 'private',
      authorization: 'Bearer private',
      'proxy-authorization': 'Bearer private',
      cookie: 'session=private',
      'set-cookie': 'session=private',
    },
    values: ['saved-test-value', { password: 'private', result: true }],
    'saved-test-value': 'must not persist',
    command: '--token private',
    assignment: 'api_key="private"',
  };
  const redact = createDiagnosticRedactor(['saved-test-value'], 'structured');
  expect(JSON.parse(redact(JSON.stringify(input)))).toStrictEqual({
    content,
    nested: {
      access_token: '[REDACTED]',
      api_key: '[REDACTED]',
      authorization: '[REDACTED]',
      'proxy-authorization': '[REDACTED]',
      cookie: '[REDACTED]',
      'set-cookie': '[REDACTED]',
    },
    values: ['[REDACTED]', { password: '[REDACTED]', result: true }],
    command: '[REDACTED]',
    assignment: '[REDACTED]',
  });
});

test('evidence preserves hashes and structured malformed output stays redacted text', () => {
  const hash = 'a'.repeat(64);
  expect({
    evidence: createDiagnosticRedactor(
      ['saved-test-value'],
      'evidence',
    )(`hash: ${hash}; saved-test-value`),
    malformed: createDiagnosticRedactor(
      ['saved-test-value'],
      'structured',
    )('{"value":"saved-test-value"'),
    diagnostic: createDiagnosticRedactor(['saved-test-value'])('saved-test-value'),
  }).toStrictEqual({
    evidence: `hash: ${hash}; [REDACTED]`,
    malformed: '{"value":"[REDACTED]"',
    diagnostic: '[REDACTED]',
  });
});
