import { loadAccount } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { readDefinition, scopeFor } from '../setup/definition.ts';
import { serverError } from '../../../server/failures.ts';
import { runProcess } from '../../../server/process.ts';
import { ensureEvalRuntimeImages } from '../../../server/runtime-images.ts';
import { readyLocalServerOrigin } from '../../origin.ts';
import type { z } from 'zod';
import { submissionFailure, isReportedAsIs } from './execute-failure.ts';
import { dryRunOutput, submittedOutput } from './execute-output.ts';
import {
  connectedPlans,
  planNote,
  readPlanCredentials,
  storePlanSecret,
} from './execute-plan-secret.ts';
import {
  createReceipt,
  loadSavedReceipt,
  parseExecuteOptions,
  previewPlans,
  requestPreview,
  selectionFor,
} from './execute-request.ts';
import { acceptExecution } from './execute-response.ts';
import type { executeOptionsSchema } from './submission.schema.ts';
import { CliError } from '../../../errors.ts';
import { apiClientError } from '../../client.ts';

/** A local server downloads runtime images in the background; wait only for this eval's. */
const awaitLocalRuntimeImages = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  evaluation: string,
  run: typeof runProcess,
) => {
  if (account.origin !== (await readyLocalServerOrigin())) {
    return;
  }
  const { config } = await readDefinition(account, evaluation);
  try {
    await ensureEvalRuntimeImages(
      run,
      config.agents.map((agent) => agent.kind),
      (message) => process.stderr.write(`${message}\n`),
    );
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw serverError(
      'SERVER_IMAGE_PULL_FAILED',
      `The runtime images this eval needs could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
      'Check that Docker is installed and running and that ~/.malm is writable, then run malm eval run again.',
    );
  }
};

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
  const connected = await connectedPlans(accountOptions, { resume: options.resume, run });
  if (options.dryRun) {
    const plans = await previewPlans(target, connected);
    // The local login check runs before any request.
    const note = await planNote(connected, plans);
    return dryRunOutput(target, await requestPreview(target, selection), note);
  }
  await awaitLocalRuntimeImages(account, options.evaluation, run);
  const saved = options.resume
    ? await loadSavedReceipt(options.resume, target)
    : await createReceipt(target, { ...options, connected }, selection);
  const credentials = await readPlanCredentials(connected, saved.receipt.request);
  const submission = { ...target, ...saved };
  try {
    const execution = await acceptExecution(submission);
    if (credentials !== undefined) {
      await storePlanSecret({
        accountOptions,
        submission,
        executionId: execution.id,
        credentials,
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
