import { createHash } from 'node:crypto';
import { PreparationPodError } from '../../pod-mode.ts';
import { downloadHostedExecutable } from '../../sources/native-executable/download/download.ts';
import { inspectLinuxExecutable } from '../../sources/native-executable/inspect-linux-executable.ts';

/**
 * Fetch a `download` source inside the builder pod and bind it to the declared
 * checksum before anything inspects or installs it. The fetch reuses the hosted
 * public-destination client: HTTPS only, public addresses only, five redirects,
 * 128 MiB and 60 s. The checksum is mandatory; a mismatch stops preparation.
 */
export const fetchBuilderDownloadSource = async (
  source: { url: string; sha256: string },
  platform: 'linux/arm64' | 'linux/amd64',
  signal: AbortSignal,
): Promise<{ body: Buffer; interpreter?: string }> => {
  const body = await downloadHostedExecutable(source.url, signal).catch(() => {
    throw new PreparationPodError(
      'PREPARATION_DOWNLOAD_FAILED',
      'Could not download the executable. Use a public HTTPS release URL (up to 128 MiB, no more than five redirects, no private hosts), then retry setup.',
    );
  });
  if (createHash('sha256').update(body).digest('hex') !== source.sha256) {
    throw new PreparationPodError(
      'PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH',
      'The downloaded executable SHA-256 does not match source.sha256. Nothing was installed. Verify the release URL and the checksum from the publisher; do not replace the checksum merely to bypass this check.',
    );
  }
  try {
    const { interpreter } = inspectLinuxExecutable(body, platform);
    return interpreter ? { body, interpreter } : { body };
  } catch (error) {
    throw new PreparationPodError(
      'PREPARATION_DOWNLOAD_INVALID',
      error instanceof Error
        ? error.message
        : 'The downloaded file is not a supported Linux binary.',
    );
  }
};
