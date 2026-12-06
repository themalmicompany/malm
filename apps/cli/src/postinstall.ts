import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairSkills } from './api-client/management/lifecycle.ts';
const workspace = process.env['INIT_CWD'];
if (workspace && existsSync(join(workspace, '.agents/skills/.malm-managed.json'))) {
  try {
    await repairSkills(workspace, fileURLToPath(new URL('../', import.meta.url)));
    process.stderr.write('Malm: project Skills repaired. Restart your agent to reload them.\n');
  } catch {
    process.stderr.write(
      'Malm: CLI installed, but project Skills were not repaired. Run malm eval setup --config ./eval.json in that project to inspect the conflict.\n',
    );
  }
}
