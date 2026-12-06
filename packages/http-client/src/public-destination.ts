import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { errorCode } from '@malm/os-compat';

const blocked4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked4.addSubnet(address, prefix, 'ipv4');
}
const global6 = new BlockList(),
  blocked6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
// Conservative IANA policy: exclude special-purpose, documentation and 6to4 ranges.
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blocked6.addSubnet(address, prefix, 'ipv6');
}

export const isPublicAddress = (address: string) => {
  const family = isIP(address);
  return family === 4
    ? !blocked4.check(address, 'ipv4')
    : family === 6 && global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
};
export const assertPublicUrl = (url: URL) => {
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Outbound HTTPS URL is not permitted.');
  }
};
export const resolvePublicDestination = async (
  url: URL,
  signal: AbortSignal,
  protectedAddresses: readonly string[] = [],
) => {
  signal.throwIfAborted();
  assertPublicUrl(url);
  const host = url.hostname.replace(/^\[|\]$/gu, ''),
    family = isIP(host);
  const denied = () => new Error('Outbound HTTPS destination is not permitted.');
  const protectedIps = new BlockList();
  for (const address of protectedAddresses) {
    protectedIps.addAddress(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  const permitted = (address: string) =>
    isPublicAddress(address) && !protectedIps.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
  if (family) {
    if (!permitted(host)) {
      throw denied();
    }
    return { address: host, family };
  }
  const resolver = new Resolver({ timeout: 5000, tries: 1 });
  const cancel = () => {
    resolver.cancel();
  };
  signal.addEventListener('abort', cancel, { once: true });
  const absent = (error: Error) => {
    if (['ENODATA', 'ENOTFOUND'].includes(errorCode(error) ?? '')) {
      return [];
    }
    throw error;
  };
  try {
    const [ipv4, ipv6] = await Promise.all([
      resolver.resolve4(host).catch(absent),
      resolver.resolve6(host).catch(absent),
    ]);
    signal.throwIfAborted();
    const addresses = [
      ...ipv4.map((address) => ({ address, family: 4 as const })),
      ...ipv6.map((address) => ({ address, family: 6 as const })),
    ];
    const selected = addresses[0];
    if (
      !selected ||
      addresses.some((entry) => isIP(entry.address) !== entry.family || !permitted(entry.address))
    ) {
      throw denied();
    }
    return selected;
  } finally {
    signal.removeEventListener('abort', cancel);
    resolver.cancel();
  }
};
