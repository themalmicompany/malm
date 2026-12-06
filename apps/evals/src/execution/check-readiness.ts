import { homedir } from 'node:os';
import { join } from 'node:path';
import { isWindows } from '@malm/os-compat';

export const harborPython = (): string =>
  join(
    process.env['MALM_HOME'] ?? join(homedir(), '.malm'),
    'runtime',
    'harbor-0.22.0',
    '.venv',
    ...(isWindows ? ['Scripts', 'python.exe'] : ['bin', 'python']),
  );
