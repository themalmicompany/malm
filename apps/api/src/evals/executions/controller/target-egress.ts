import { lookup } from 'node:dns/promises';
import type { z } from 'zod';
import { egressHostname } from '@malm/eval-contracts';
import type { controllerTargetCredentialsSchema } from './credentials.schema.ts';

type TargetEgress = NonNullable<z.infer<typeof controllerTargetCredentialsSchema>['egress']>;

const pinEgressPeer = (egress: TargetEgress, url: URL, address: string) => {
  const host = egressHostname.safeParse(url.hostname).data;
  const port = Number(url.port || 443);
  let peer = egress.find((item) => item.address === address && item.port === port);
  if (!peer) {
    peer = { address, port };
    egress.push(peer);
  }
  if (host && !peer.hosts?.includes(host)) {
    peer.hosts = [...(peer.hosts ?? []), host].sort();
  }
};

/**
 * Resolve each allowlisted origin once on the controller and pin the pod's
 * resolution of its hostname to those peers. IP literals and names the pod
 * cannot pin keep their egress rule without a pin.
 */
export const resolveTargetEgress = async (origins: Iterable<string>): Promise<TargetEgress> => {
  const egress: TargetEgress = [];
  for (const origin of origins) {
    const url = new URL(origin);
    const resolved = await lookup(url.hostname, { family: 4, all: true });
    if (!resolved.length || resolved.length > 16) {
      throw new Error('Target endpoint has no bounded public IPv4 route.');
    }
    for (const { address } of resolved) {
      pinEgressPeer(egress, url, address);
    }
  }
  return egress.sort(
    (left, right) => left.address.localeCompare(right.address) || left.port - right.port,
  );
};
