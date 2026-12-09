import { loadAccount } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { scopeFor } from '../setup/definition.ts';
import { runProcess } from '../../../server/process.ts';
import type { z } from 'zod';
import { submissionFailure, isReportedAsIs } from './execute-failure.ts';
import { dryRunOutput, submittedOutput } from './execute-output.ts';
import { claudePlanSelected, readPlanToken, storePlanSecret } from './execute-plan-secret.ts';
import {
  createReceipt,
  loadSavedReceipt,
  parseExecuteOptions,
  previewOnPlan,
  requestPreview,
  selectionFor,
} from './execute-request.ts';
import { acceptExecution } from './execute-response.ts';
import type { executeOptionsSchema } from './submission.schema.ts';
import { CliError } from '../../../errors.ts';
import { apiClientError } from '../../client.ts';

const submitEvaluation = async (
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof executeOptionsSchema>,
  dependencies: { run?: typeof runProcess } = {},
) => {
  const options = parseExecuteOptions(raw);
  const run = dependencies.run ?? runProcess;
  const account = await loadAccount(accountOptions);
  const target = { account, binding: scopeFor(account), id: options.evaluation };
  const selection = selectionFor(options.trial);
  const claudePlan = await claudePlanSelected(accountOptions, { resume: options.resume, run });
  if (options.dryRun) {
    return dryRunOutput(
      target,
      await requestPreview(target, selection),
      await previewOnPlan(target, claudePlan),
    );
  }
  const saved = options.resume
    ? await loadSavedReceipt(options.resume, target)
    : await createReceipt(target, { ...options, claudePlan }, selection);
  const planToken = await readPlanToken(claudePlan, saved.receipt.request);
  const submission = { ...target, ...saved };
  try {
    const execution = await acceptExecution(submission);
    if (planToken !== undefined) {
      await storePlanSecret({
        accountOptions,
        submission,
        executionId: execution.id,
        token: planToken,
        run,
      });
    }
    return submittedOutput(submission, execution, Boolean(options.resume));
  } catch (error) {
    if (isReportedAsIs(error)) {
      throw error;
    }
    throw submissionFailure(error, submission);
  }
};

export const executeEvaluation: typeof submitEvaluation = async (...args) => {
  try {
    return await submitEvaluation(...args);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      'EXECUTION_UNAVAILABLE',
      'Could not validate the request, receipt or current sealed inputs. Check setup and receipt flags before retrying.',
    );
  }
};
