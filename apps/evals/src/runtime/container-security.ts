import { readFile } from 'node:fs/promises';

const readAppArmorProfiles = async () => {
  const enabled = await readFile('/sys/module/apparmor/parameters/enabled', 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return 'N';
      }
      throw error;
    },
  );
  return enabled.trim() === 'Y'
    ? (await readFile('/sys/kernel/security/apparmor/profiles', 'utf8')).split('\n')
    : null;
};

export const readBuilderSecurityProfile = async () => {
  const profiles = await readAppArmorProfiles();
  if (profiles?.includes('malm-build-v1 (enforce)')) {
    return 'apparmor-v1' as const;
  }
  if (!profiles && process.env['MALM_LOCAL_INTERNAL_BUILDER'] === '1') {
    return 'internal-local-v1' as const;
  }
  throw new Error('Owned builds require the enforcing malm-build-v1 AppArmor profile.');
};

export const readTrialSecurityProfile = async () => {
  const profiles = await readAppArmorProfiles();
  if (!profiles) {
    return 'internal-local-v1' as const;
  }
  if (profiles.includes('malm-trial-v1 (enforce)')) {
    return 'apparmor-v1' as const;
  }
  throw new Error('Trial execution requires the enforcing malm-trial-v1 AppArmor profile.');
};
