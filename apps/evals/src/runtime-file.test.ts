import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { evaluationRuntimeFile, evaluationRuntimeProgram } from './runtime-file.ts';

test('source execution resolves runtime files beside the source tree by default', () => {
  vi.stubEnv('MALM_EVAL_RUNTIME_DIR', '');
  try {
    expect(evaluationRuntimeFile('execution/harbor/harbor-launcher.py')).toStrictEqual(
      join(import.meta.dirname, 'execution/harbor/harbor-launcher.py'),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test('the local runtime override selects built assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-runtime-file-'));
  try {
    await writeFile(join(directory, 'program.js'), 'built\n');
    vi.stubEnv('MALM_EVAL_RUNTIME_DIR', directory);
    expect(evaluationRuntimeFile('program.js')).toStrictEqual(join(directory, 'program.js'));
    expect(await evaluationRuntimeProgram('program')).toStrictEqual('built\n');
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unbuilt runtime program falls back to its TypeScript source', async () => {
  vi.stubEnv('MALM_EVAL_RUNTIME_DIR', '');
  try {
    expect(await evaluationRuntimeProgram('results/html/report')).toContain('prepareMalmPrint');
  } finally {
    vi.unstubAllEnvs();
  }
});
