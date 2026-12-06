import { parseJson, type JsonValue } from '@malm/contracts';
import {
  credentialRules as defaultCredentialRules,
  stringAnonymize,
  type Rules,
} from '@visulima/redact';
import { EVALUATION_REDACTION_TEXT } from '../redaction.constants.ts';

const credentialRules: Rules = [
  {
    key: 'oauth-token',
    pattern:
      /\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|sk-ant-oat\d+-[A-Za-z0-9_-]+)\b/gu,
    replacement: EVALUATION_REDACTION_TEXT,
  },
  ...defaultCredentialRules.map((rule) =>
    typeof rule === 'object' ? { ...rule, replacement: EVALUATION_REDACTION_TEXT } : rule,
  ),
  {
    key: 'credential-header',
    pattern: /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/giu,
    replacement: EVALUATION_REDACTION_TEXT,
  },
  {
    key: 'credential-assignment',
    pattern:
      /(?:--|["']?)[\w-]*(?:token|password|secret|api[_-]?key|credential|private[_-]?key|[_-]pat)["']?(?:\s*[:=]\s*|\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu,
    replacement: EVALUATION_REDACTION_TEXT,
  },
];

/** Known values and common credential forms are removed before any diagnostic is persisted. */
export const createDiagnosticRedactor = (
  secrets: string[],
  mode: 'diagnostic' | 'evidence' | 'structured' = 'diagnostic',
) => {
  const rules =
    mode !== 'diagnostic'
      ? credentialRules.filter(
          (rule) => typeof rule !== 'object' || !['apikey', 'awskey', 'crypto'].includes(rule.key),
        )
      : credentialRules;
  const known = [
    ...new Set(
      secrets
        .filter(Boolean)
        .flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]),
    ),
  ].sort((a, b) => b.length - a.length);
  const replaceKnown = (text: string): string => {
    for (const value of known) {
      text = text.split(value).join(EVALUATION_REDACTION_TEXT);
    }
    return text;
  };
  const proseRules: Rules = rules.map((rule) =>
    typeof rule === 'object' && rule.key === 'credential-assignment'
      ? {
          ...rule,
          pattern:
            /(?:--[\w-]*(?:token|password|secret|api[_-]?key|credential|private[_-]?key|[_-]pat)\s+|(?:--|["']?)[\w-]*(?:token|password|secret|api[_-]?key|credential|private[_-]?key|[_-]pat)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu,
        }
      : rule,
  );
  const sanitize = (value: JsonValue): JsonValue => {
    if (typeof value === 'string') {
      return stringAnonymize(replaceKnown(value), proseRules);
    }
    if (Array.isArray(value)) {
      return value.map(sanitize);
    }
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => replaceKnown(key) === key)
          .map(([key, item]) => [
            key,
            /(?:token|password|secret|api.*key|credential|private.*key|[_-]pat)$|^(?:(?:proxy-)?authorization|(?:set-)?cookie|pat)$/iu.test(
              key,
            )
              ? EVALUATION_REDACTION_TEXT
              : sanitize(item),
          ]),
      );
    }
    return value;
  };
  return (text: string): string => {
    if (mode === 'structured') {
      try {
        return JSON.stringify(sanitize(parseJson(text)));
      } catch {
        // Malformed output remains diagnostic text, not an invented model response.
      }
    }
    return stringAnonymize(replaceKnown(text), rules);
  };
};
