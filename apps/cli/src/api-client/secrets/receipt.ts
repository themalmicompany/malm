import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { toJsonValue, type secretMetadataSchema } from '@malm/contracts';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import { optionalLocalJson, writeLocalJson } from '../files/local.ts';
import { receiptSchema } from './secrets.schema.ts';

export type SecretMetadata = z.infer<typeof secretMetadataSchema>;
export type SaveAction = 'add' | 'replace' | 'delete';
type Receipt = z.infer<typeof receiptSchema>;
/** The nonsecret local receipt of an operation, read before anything is sent. */
type ReceiptFile = { path: string; saved: Receipt | null };

export const readReceipt = async (name: string): Promise<ReceiptFile> => {
  const directory = resolve('.malm', 'secrets');
  const path = join(directory, `${name}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return { path, saved: await optionalLocalJson(path, receiptSchema) };
};
export const assertReceiptAccount = (
  saved: Receipt | null,
  bound: Pick<Receipt, 'origin' | 'profile' | 'org_id'>,
) => {
  if (
    saved &&
    (saved.origin !== bound.origin ||
      saved.profile !== bound.profile ||
      saved.org_id !== bound.org_id)
  ) {
    throw new CliError({
      code: 'SECRET_RECEIPT_SCOPE',
      message: 'The secret receipt belongs to another API/profile/organization.',
      hint: 'Use the original account and directory to reconcile it. No secret was sent.',
    });
  }
};
const assertNoNewerRevision = (
  { path, saved }: ReceiptFile,
  action: SaveAction,
  current: SecretMetadata | undefined,
) => {
  if (
    saved &&
    !saved.completed &&
    saved.action === action &&
    current &&
    current.id === saved.id &&
    (action === 'add' ? current.revision === 1 : current.revision !== saved.expected_revision)
  ) {
    throw new CliError({
      code: 'SECRET_RECEIPT_CONFLICT',
      message:
        'The secret changed after an uncertain operation. No newer revision was overwritten.',
      hint: `Read the current secret metadata and review ${path}. Only after deciding to start a new change, archive that nonsecret receipt and repeat the command. Never discard an uncertain receipt automatically.`,
      details: { receipt_path: path },
    });
  }
};
/** The secret an earlier operation already produced, with its receipt marked complete. */
const recordedResult = async (
  { path, saved }: ReceiptFile,
  action: SaveAction,
  current: SecretMetadata | undefined,
) => {
  if (
    saved &&
    current?.id === saved.id &&
    saved.action === action &&
    (action === 'add' || !saved.completed)
  ) {
    await writeLocalJson(path, toJsonValue({ ...saved, completed: true }));
    return current;
  }
  return undefined;
};
/** Settle the saved receipt against the current secret; returns a result needing no request. */
export const settleReceipt = async (
  receipt: ReceiptFile,
  action: SaveAction,
  current: SecretMetadata | undefined,
) => {
  assertNoNewerRevision(receipt, action, current);
  const recorded = await recordedResult(receipt, action, current);
  if (recorded) {
    return recorded;
  }
  if (receipt.saved && current && current.id !== receipt.saved.id) {
    throw new CliError({
      code: 'SECRET_RECEIPT_CONFLICT',
      message: 'The saved secret identity differs from this organization secret.',
      hint: 'Inspect the receipt and current secret before retrying; no token was sent.',
    });
  }
  return action === 'delete' && current?.status === 'disabled' ? current : undefined;
};
/** Retry an unfinished receipt for the same revision, otherwise start a new operation. */
export const pendingReceipt = (
  saved: Receipt | null,
  current: SecretMetadata | undefined,
  draft: z.input<typeof receiptSchema>,
) =>
  saved &&
  !saved.completed &&
  saved.action === draft.action &&
  (!current || saved.expected_revision === current.revision)
    ? saved
    : receiptSchema.parse(draft);
