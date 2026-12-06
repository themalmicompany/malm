import { inspectCompatibilityLinks, synchronizeCompatibilityPlan } from './compatibility.ts';
import {
  PartialSkillInstallationError,
  type DestinationReceipt,
  type InstallationReceipt,
} from './installation-types.ts';
import { SkillInstallerError, type BundledSuite } from '../manifest.ts';
import { synchronizeRoot } from './synchronization/synchronize-root.ts';
import type { SkillDestination } from '../targets.ts';

export {
  CompatibilitySkillError,
  PartialSkillInstallationError,
  type InstallationReceipt,
} from './installation-types.ts';
export { inspectCompatibilityLinks } from './compatibility.ts';

function failedReceipt(destination: SkillDestination): DestinationReceipt {
  return {
    agents: destination.agents,
    scope: destination.scope,
    location: destination.location,
    status: 'failed',
    code: 'SKILL_INSTALLATION_FAILED',
  };
}

function receiptForSuite(suite: BundledSuite): InstallationReceipt {
  return {
    package: suite.packageName,
    binary: suite.binary,
    version: suite.version,
    skills: suite.skills,
    destinations: [],
  };
}

export async function synchronizeSkillSuite(
  suite: BundledSuite,
  destinations: readonly SkillDestination[],
): Promise<InstallationReceipt> {
  const compatibilityPlans = await inspectCompatibilityLinks(suite, destinations);
  const receipt = receiptForSuite(suite);
  const installedRoots = new Set<string>();
  for (const destination of destinations) {
    try {
      await synchronizeRoot(suite, destination);
      installedRoots.add(destination.root);
      receipt.destinations.push({
        agents: destination.agents,
        scope: destination.scope,
        location: destination.location,
        status: 'installed',
      });
    } catch (error) {
      receipt.destinations.push({
        ...failedReceipt(destination),
        code: error instanceof SkillInstallerError ? error.code : 'SKILL_INSTALLATION_FAILED',
      });
    }
  }
  for (const plan of compatibilityPlans) {
    if (!installedRoots.has(plan.sourceRoot)) {
      receipt.destinations.push({
        agents: plan.agents,
        scope: plan.scope,
        location: plan.location,
        status: 'failed',
        code: 'SKILL_INSTALLATION_FAILED',
      });
      continue;
    }
    try {
      await synchronizeCompatibilityPlan(suite, plan);
      receipt.destinations.push({
        agents: plan.agents,
        scope: plan.scope,
        location: plan.location,
        status: 'installed',
      });
    } catch (error) {
      receipt.destinations.push({
        agents: plan.agents,
        scope: plan.scope,
        location: plan.location,
        status: 'failed',
        code: error instanceof SkillInstallerError ? error.code : 'SKILL_INSTALLATION_FAILED',
      });
    }
  }
  if (receipt.destinations.some((destination) => destination.status === 'failed')) {
    throw new PartialSkillInstallationError(receipt);
  }
  return receipt;
}
