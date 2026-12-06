/**
 * The run pod's output crosses one stream only: `pods/log` returns the run
 * container's merged stdout and stderr, and kubelet rotates that log at about
 * 10 MiB. A static helper inside the run container frames both streams onto its
 * own stdout, so they arrive separately and binary-safe, and it enforces the
 * run's byte cap while the command is still running.
 *
 * Frame grammar, one frame per line, ASCII only:
 *
 *   \u0001MALM1 OUT <base64>
 *   \u0001MALM1 ERR <base64>
 *   \u0001MALM1 LIMIT            (terminal: the cap was exceeded)
 *   \u0001MALM1 EXIT <base64>    (terminal: the command's exit status)
 *
 * The helper writes nothing to its stderr, so every byte in the pod log is a
 * frame. An incomplete log (rotation, or a pod that died mid-frame) has no
 * terminal frame and is never read as a result.
 */
export const preparationPodFramePrefix = '\u0001MALM1';

/**
 * Base64 framing costs a third, and kubelet rotates the log at about 10 MiB, so
 * a decoded run cap above this cannot be read back reliably. A run whose
 * caller asks for more refuses before its pod exists.
 */
export const preparationPodOutputLimit = 6 * 1024 ** 2;

/** Framed bytes the coordinator reads: the decoded limit plus base64 and frame overhead. */
export const preparationPodLogReadLimit = 9 * 1024 ** 2;

/**
 * The static Go helper's path. `infra/kubernetes/trials/runtime/Dockerfile`
 * builds it into the sealed compute image (golden-frame tests run in its builder
 * stage), and the run pod's init container copies it into the helper emptyDir.
 */
export const preparationPodHelperPath = '/helper/malm-run-helper';

export type PreparationPodLog = {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  limited: boolean;
  complete: boolean;
};

/** Decode a framed pod log up to `preparationPodLogReadLimit` in one pass. */
export const decodePreparationPodLog = (
  bytes: Buffer,
  prefix = preparationPodFramePrefix,
): PreparationPodLog => {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let exitCode: number | null = null;
  let limited = false;
  let complete = false;
  for (const line of bytes.toString('latin1').split('\n')) {
    if (!line.startsWith(`${prefix} `)) {
      continue;
    }
    const [kind, payload = ''] = line.slice(prefix.length + 1).split(' ');
    if (kind === 'OUT' || kind === 'ERR') {
      const chunk = Buffer.from(payload, 'base64');
      (kind === 'OUT' ? stdout : stderr).push(chunk);
      continue;
    }
    if (kind === 'LIMIT') {
      limited = true;
      complete = true;
      continue;
    }
    if (kind === 'EXIT' && payload) {
      const status = Number(Buffer.from(payload, 'base64').toString('utf8'));
      if (Number.isSafeInteger(status) && status >= 0 && status <= 255) {
        exitCode = status;
        complete = true;
      }
    }
  }
  return {
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    exitCode,
    limited,
    complete,
  };
};
