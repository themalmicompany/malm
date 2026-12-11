import type { z } from 'zod';
import { ZodError } from 'zod';
import type { ApiErrorCode } from './api-error-codes.ts';
import type { apiErrorResponseSchema } from './api-errors.schema.ts';

/** The API rejects a CLI older than `MIN_CLI_VERSION` with this code and HTTP 426. */
export const cliVersionUnsupportedCode = 'CLI_VERSION_UNSUPPORTED' satisfies ApiErrorCode;

/** A message alone, or a message with an explicit recovery hint or details. */
type ApiErrorText =
  | string
  | ({ message: string } & Partial<
      Pick<z.infer<typeof apiErrorResponseSchema>['error'], 'details' | 'hint'>
    >);

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly hint: string;
  readonly details: z.infer<typeof apiErrorResponseSchema>['error']['details'];
  constructor(status: number, code: ApiErrorCode, text: ApiErrorText) {
    const recovery = typeof text === 'string' ? { message: text } : text;
    super(recovery.message);
    this.status = status;
    this.code = code;
    this.hint = recovery.hint ?? apiRecoveryHint(status, code);
    this.details = recovery.details;
  }
}

const issueText = (value: string, maximum: number): string =>
  value.replaceAll(/\p{Cc}/gu, '').slice(0, maximum);

/** One cap keeps every error body inside the CLI's 64 KiB response budget. */
export const zodIssueFieldLimit = 16;

/**
 * The durable shape of one validation issue, shared by API error details and
 * local CLI output. Messages and unknown key names are presentation-safe:
 * control characters are removed and lengths are bounded.
 */
export type ZodIssueField = {
  path: string[];
  code: string;
  message: string;
  keys?: string[];
};

type IssueValue = string | number | bigint | boolean | symbol | null | undefined;

type ValidationIssue = {
  readonly path: readonly PropertyKey[];
  readonly code: string;
  readonly message: string;
  readonly keys?: readonly string[];
  readonly values?: readonly IssueValue[];
  readonly errors?: readonly (readonly ValidationIssue[])[];
  readonly discriminator?: string | undefined;
};

type ResolvedIssue = {
  readonly path: readonly PropertyKey[];
  readonly code: string;
  readonly message: string;
  readonly keys?: readonly string[];
  readonly values?: readonly IssueValue[];
  /** Set when branches were merged: this shape rejected the discriminator. */
  readonly literal?: true;
};

const samePath = (left: readonly PropertyKey[], right: readonly PropertyKey[]): boolean =>
  left.length === right.length && left.every((part, index) => part === right[index]);

/** Discriminated unions already report their allowed discriminator; only plain unions need help. */
const isPlainUnion = (
  issue: ValidationIssue,
): issue is ValidationIssue & { errors: readonly (readonly ValidationIssue[])[] } =>
  issue.code === 'invalid_union' && issue.discriminator === undefined && issue.errors !== undefined;

const literalText = (value: IssueValue): string =>
  typeof value === 'string' ? JSON.stringify(value) : String(value);

const literalMessage = (values: readonly IssueValue[]): string =>
  `Invalid input: expected ${values.map(literalText).join(' | ')}`;

/** Report one actionable literal mismatch when every branch failed the same one. */
const mergedLiteral = (branches: readonly (readonly ResolvedIssue[])[]): ResolvedIssue | null => {
  const literals = branches
    .map((branch) => branch.find((issue) => issue.values !== undefined))
    .filter(
      (issue): issue is ResolvedIssue & { values: readonly IssueValue[] } => issue !== undefined,
    );
  const first = literals[0];
  if (
    literals.length !== branches.length ||
    first === undefined ||
    !literals.every((issue) => samePath(issue.path, first.path))
  ) {
    return null;
  }
  const distinct = [
    ...new Map(
      literals.flatMap((issue) => issue.values).map((value) => [literalText(value), value]),
    ).values(),
  ];
  const shared =
    literals.every((issue) => issue.message === first.message) &&
    literals.every((issue) => issue.message !== literalMessage(issue.values));
  return {
    path: first.path,
    code: 'invalid_value',
    message: shared ? first.message : literalMessage(distinct),
    values: distinct,
    literal: true,
  };
};

/** Count raw issues, including every alternative of a nested union. */
const issueCount = (issues: readonly ValidationIssue[]): number =>
  issues.reduce(
    (total, issue) =>
      total +
      (isPlainUnion(issue) ? issue.errors.reduce((sum, branch) => sum + issueCount(branch), 0) : 1),
    0,
  );

/** A wrong value shape or discriminator indicates a branch that does not fit. */
const branchRank = (branch: readonly ResolvedIssue[], path: readonly PropertyKey[]): number =>
  branch.some((issue) => issue.code === 'invalid_type' && samePath(issue.path, path))
    ? 2
    : branch.some((issue) => issue.literal === true)
      ? 1
      : 0;

/** Unrecognized key entries: fewer means the branch recognized more of the input. */
const unrecognizedKeyCount = (branch: readonly ResolvedIssue[]): number =>
  branch.reduce(
    (total, issue) => total + (issue.code === 'unrecognized_keys' ? (issue.keys?.length ?? 0) : 0),
    0,
  );

/** Lexicographic preference: best rank, then fewest issues, then most recognized keys. */
const branchBetter = (
  branch: { rank: number; count: number; unknown: number },
  chosen: { rank: number; count: number; unknown: number },
): boolean =>
  branch.rank !== chosen.rank
    ? branch.rank < chosen.rank
    : branch.count !== chosen.count
      ? branch.count < chosen.count
      : branch.unknown < chosen.unknown;

/**
 * Expand a plain union to the branch that best explains the input. A literal
 * mismatch every branch reports at one path is merged; otherwise the closest
 * branch wins: a wrong shape ranks last, then the fewest issues, then the
 * branch that recognizes the most keys. Full ties keep the first branch.
 */
const resolveIssues = (
  issues: readonly ValidationIssue[],
  basePath: readonly PropertyKey[],
): ResolvedIssue[] =>
  issues.flatMap((issue) => {
    const path = [...basePath, ...issue.path];
    if (!isPlainUnion(issue)) {
      return [
        {
          path,
          code: issue.code,
          message: issue.message,
          ...(issue.keys === undefined ? {} : { keys: issue.keys }),
          ...(issue.values === undefined ? {} : { values: issue.values }),
        },
      ];
    }
    const branches = issue.errors.map((branch) => resolveIssues(branch, path));
    const literal = mergedLiteral(branches);
    if (literal !== null) {
      return [literal];
    }
    const counts = issue.errors.map(issueCount);
    const [first, ...rest] = branches.map((resolved, index) => ({
      resolved,
      rank: branchRank(resolved, path),
      count: counts[index] ?? 0,
      unknown: unrecognizedKeyCount(resolved),
    }));
    if (first === undefined) {
      return [];
    }
    return rest.reduce((chosen, branch) => (branchBetter(branch, chosen) ? branch : chosen), first)
      .resolved;
  });

const issueField = (issue: ResolvedIssue): ZodIssueField => ({
  path: issue.path.slice(0, 12).map((part) => issueText(String(part), 64)),
  code: issue.code,
  message: issueText(issue.message, 512),
  ...(issue.keys === undefined
    ? {}
    : { keys: issue.keys.slice(0, 16).map((key) => issueText(key, 64)) }),
});

/** Presentation-ready details with one shared cap and an explicit truncation hint. */
export const zodIssueDetails = (
  issues: readonly ValidationIssue[],
  limit = zodIssueFieldLimit,
): { fields: ZodIssueField[]; truncated?: true; omitted?: number } => {
  const resolved = resolveIssues(issues, []);
  return {
    fields: resolved.slice(0, limit).map(issueField),
    ...(resolved.length > limit ? { truncated: true, omitted: resolved.length - limit } : {}),
  };
};

/** The response status and code, the request's correlation ID and whether it was a safe read. */
export type ApiErrorResponseContext = {
  status: number;
  code: string;
  requestId: string;
  safeRead: boolean;
};

/** Both API listeners expose the same safe recovery contract, never raw internal errors. */
export const apiErrorResponse = (
  error: Error,
  { status, code, requestId, safeRead }: ApiErrorResponseContext,
): z.infer<typeof apiErrorResponseSchema> => ({
  error: {
    code,
    message: error instanceof ApiError ? error.message : 'Request could not be processed.',
    retryable: safeRead && (status === 429 || status === 503),
    request_id: requestId,
    hint: error instanceof ApiError ? error.hint : apiRecoveryHint(status, code),
    ...(error instanceof ApiError && error.details ? { details: error.details } : {}),
    ...(error instanceof ZodError ? { details: zodIssueDetails(error.issues) } : {}),
  },
});

const planReconnectHint =
  'Reconnect the plan with malm ai-providers add claude-plan, or run codex login for the ChatGPT plan, then run the evaluation again.';

const codeHints = new Map<string, string>([
  [
    'MODEL_GRANT_INVALID',
    'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
  ],
  [
    'MODEL_SCOPE_INVALID',
    'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
  ],
  [
    'MODEL_BUSY',
    'Wait for a model slot and reconcile the same attempt. Do not create replacement execution work.',
  ],
  ...['MODEL_CANCELLED', 'MODEL_TIMEOUT', 'MODEL_UNAVAILABLE', 'MODEL_RESPONSE_LIMIT'].map(
    (code): [string, string] => [
      code,
      'Preserve the attempt evidence and read its current state. A failed or interrupted model response does not prove the provider did no work.',
    ],
  ),
  [
    'MODEL_PROVIDER_AUTH_REJECTED',
    'The operator model key was rejected by the provider. Set a valid key and run malm server down and malm server up; retrying will not help.',
  ],
  [
    'MODEL_PROVIDER_PERMISSION_DENIED',
    'The operator model key lacks permission for this model or workspace. Use a key with access and run malm server down and malm server up; retrying will not help.',
  ],
  [
    'MODEL_PROVIDER_CREDIT_EXHAUSTED',
    'The provider account has no credit or quota. Add credit or use another key, then run malm server down and malm server up; retrying will not help.',
  ],
  ['PLAN_AUTH_REJECTED', planReconnectHint],
  ['TRIAL_PLAN_SECRET_INVALID', planReconnectHint],
  ['TRIAL_PLAN_SECRET_MISSING', planReconnectHint],
  [
    'TRIAL_PLAN_SECRET_READ_FAILED',
    'Retry the attempt. If it repeats, check that the local Malm server and its cluster are healthy.',
  ],
  [
    'PLAN_RATE_LIMITED',
    'The plan usage limit was reached. Wait before retrying; do not switch credentials to bypass it.',
  ],
]);

const statusHints = new Map<number, string>([
  [401, 'Select a valid organization API key and verify the selected API origin.'],
  [403, 'Check the selected organization and its access status with an administrator.'],
  [404, 'Check the resource ID within the selected organization.'],
  [
    409,
    'Read the current resource and revision, then reconcile the same request before changing it.',
  ],
  [
    429,
    'Wait for the indicated Retry-After delay or available capacity. Do not create a replacement execution.',
  ],
  ...[400, 413, 415].map((status): [number, string] => [
    status,
    'Correct the request fields or upload size indicated by this error before submitting again.',
  ]),
]);

/** Recovery guidance never assumes a failed write had no effect. */
export const apiRecoveryHint = (status: number, code?: string): string =>
  (code === undefined ? undefined : codeHints.get(code)) ??
  statusHints.get(status) ??
  'Read the current operation state before retrying a write. Preserve its request ID and report this correlation ID if the failure persists.';
