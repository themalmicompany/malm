import { readFile, readdir, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { supervisorIdentitySchema } from '@malm/eval-contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { observeContainerProcess, readContainer } from '../../containers/engine.ts';
import { readOperation } from '../../containers/journal.ts';
import { sealResourceFile } from '../../resource-files.ts';
import { builderReadySchema } from '../builder.schema.ts';
import { readBuilderSecurityProfile } from '../../../../runtime/container-security.ts';

const pids = async (group: string, maximum: number): Promise<string[]> => {
  const collected = new Set<string>(),
    pending = [group];
  let count = 0;
  while (pending.length) {
    const current = pending.pop();
    if (!current || ++count > 256) {
      throw new Error('Builder cgroup inventory exceeded.');
    }
    for (const pid of (await readFile(join(current, 'cgroup.procs'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)) {
      collected.add(pid);
    }
    if (collected.size > maximum) {
      throw new Error('Builder process inventory exceeded.');
    }
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        pending.push(join(current, entry.name));
      }
    }
  }
  return [...collected];
};
export const proveBuilderDaemon = async (
  preparation: PreparationOptions,
  directory: string,
  profileSha: string,
  signal?: AbortSignal,
) => {
  const facts = await readOperation(preparation, directory);
  const securityProfile = await readBuilderSecurityProfile();
  if (!facts.created) {
    throw new Error('Builder identity missing.');
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const container = await readContainer(facts.created.value.container_id);
    const root = await observeContainerProcess(preparation, container);
    const candidates = [];
    for (const pid of await pids(`/sys/fs/cgroup${root.cgroup}`, preparation.resources.pids)) {
      const executable = await readlink(`/proc/${pid}/exe`).catch(() => '');
      if (basename(executable) === 'buildkitd') {
        candidates.push(pid);
      }
    }
    if (candidates.length > 1) {
      throw new Error('Ambiguous builder daemon.');
    }
    const pid = candidates[0];
    if (pid) {
      const before = await readFile(`/proc/${pid}/stat`, 'utf8');
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const group = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim();
      const after = await readFile(`/proc/${pid}/stat`, 'utf8');
      const start = before.slice(before.lastIndexOf(')') + 2).split(' ')[19];
      if (
        !/^NoNewPrivs:\s+1$/mu.test(status) ||
        !/^Seccomp:\s+2$/mu.test(status) ||
        !/^Uid:\s+1000\s+1000\s+1000\s+1000$/mu.test(status) ||
        (securityProfile === 'apparmor-v1' &&
          (await readFile(`/proc/${pid}/attr/current`, 'utf8')).trim() !==
            'malm-build-v1 (enforce)') ||
        !group.startsWith(`0::${root.cgroup}`) ||
        start !== after.slice(after.lastIndexOf(')') + 2).split(' ')[19]
      ) {
        throw new Error('Builder daemon security proof failed.');
      }
      const daemon = supervisorIdentitySchema.parse({
        boot_id: root.process.boot_id,
        pid: Number(pid),
        start_ticks: start,
      });
      return sealResourceFile(join(directory, 'builder-ready.json'), builderReadySchema, {
        schema_version: 1,
        profile_sha256: profileSha,
        daemon,
        cgroup: root.cgroup,
        no_new_privileges: true,
        seccomp_filter: true,
        observed_at: new Date().toISOString(),
      });
    }
    await setTimeout(25);
  }
  throw new Error('Builder daemon did not become ready.');
};
