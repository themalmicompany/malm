import { fileURLToPath } from 'node:url';
import { repairSkills } from './api-client/management/lifecycle.ts';
import { hasManagedSkills } from './skills/skill-lifecycle.ts';
const workspace = process.env['INIT_CWD'];
if (workspace && hasManagedSkills(workspace)) {
  try {
    await repairSkills(workspace, fileURLToPath(new URL('../', import.meta.url)));
    process.stderr.write('Malm: project Skills repaired. Restart your agent to reload them.\n');
  } catch {
    process.stderr.write(
      'Malm: CLI installed, but project Skills were not repaired. Run malm eval setup --config ./eval.json in that project to inspect the conflict.\n',
    );
  }
} else {
  process.stderr.write(
    'Malm: run malm skills install --global to add the Malm Skills for all projects, or malm eval setup --init to add them to one project.\n',
  );
}
