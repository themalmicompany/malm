import { CliError } from '../../../errors.ts';
import { aiProviderMissingHint } from './execute-failure.ts';
import { accountArguments } from '../../account.ts';
import type { Execution } from './execute-response.ts';
import type { Submission, Target, requestPreview } from './execute-request.ts';

// The caller reads the submission fields on either result, as the single return union allowed.
type PreviewOutput = Awaited<ReturnType<typeof requestPreview>> & {
  evaluation_id: string;
  organization_id: string;
  dry_run: boolean;
  reviews?: string;
  next_action?: undefined;
  receipt_path?: undefined;
};

export const dryRunOutput = (
  { binding, id }: Target,
  preview: Awaited<ReturnType<typeof requestPreview>>,
  plan: boolean,
): PreviewOutput => {
  const missing = preview.blockers.find((blocker) => blocker.code === 'AI_PROVIDER_MISSING');
  if (missing) {
    throw new CliError({
      code: 'AI_PROVIDER_MISSING',
      message: missing.message,
      hint: aiProviderMissingHint,
    });
  }
  return {
    evaluation_id: id,
    organization_id: binding.organization_id,
    dry_run: true,
    ...preview,
    ...(plan
      ? {
          reviews:
            'AI reviews, and analysis of Claude Code agents, run on the Claude plan and count against its usage limits.',
        }
      : {}),
  };
};

export const submittedOutput = (
  submission: Submission,
  execution: Execution,
  resumed: boolean,
) => ({
  execution,
  receipt_path: submission.receiptPath,
  resumed,
  next_action: {
    argv: [
      'malm',
      ...accountArguments(submission.account),
      'execution',
      'watch',
      '--evaluation',
      execution.evaluation_id,
      '--execution',
      execution.id,
      '--request',
      execution.work_request.request_id,
    ],
    cwd: process.cwd(),
  },
});
