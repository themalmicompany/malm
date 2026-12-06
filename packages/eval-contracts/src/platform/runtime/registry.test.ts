import { expect, test } from 'vitest';
import { runtimeRegistryReference } from './registry.ts';

const imageId = `sha256:${'a'.repeat(64)}`;
const tag = 'a'.repeat(64);

test('a catalog image becomes the digest-pinned reference every deploy publishes', () => {
  // The controller's configured registry and lane F's k3d registry differ only
  // in the host; both callers form the same path and digest.
  expect({
    cloud: runtimeRegistryReference('registry.example:5000', imageId),
    k3d: runtimeRegistryReference('k3d-malm-registry:5000', imageId),
  }).toStrictEqual({
    cloud: `registry.example:5000/malm/runtime/${tag}@${imageId}`,
    k3d: `k3d-malm-registry:5000/malm/runtime/${tag}@${imageId}`,
  });
});
