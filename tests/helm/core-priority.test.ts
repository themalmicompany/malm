import { describe, expect, test } from 'vitest';
import {
  child,
  children,
  findResource,
  helmAvailable,
  localControllerArgs,
  podSpecs,
  record,
  render,
  templateSpec,
} from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: core pod priority and storage', () => {
  test('core pods request ephemeral storage and outrank trial, preparation and builder pods', () => {
    const { docs } = render(undefined, localControllerArgs('a0000000-0000-4000-8000-000000000004'));
    expect(findResource(docs, 'PriorityClass', 'malm-core')).toMatchObject({
      value: 100000,
      globalDefault: false,
    });
    for (const name of ['malm-postgresql', 'malm-api', 'malm-model-gateway', 'malm-controller']) {
      const spec = templateSpec(findResource(docs, 'Deployment', name));
      expect(spec?.['priorityClassName'], name).toBe('malm-core');
      const [main] = children(spec, 'containers');
      expect(
        record(child(child(main, 'resources'), 'requests'))['ephemeral-storage'],
        name,
      ).toMatch(/^\d+Mi$/u);
    }
    // Trial, preparation and builder pods keep the default priority 0 below the core class.
    for (const pod of podSpecs(docs)) {
      if (pod['priorityClassName'] !== 'malm-core') {
        expect(
          pod['priorityClassName'],
          String(children(pod, 'containers')[0]?.name),
        ).toBeUndefined();
      }
    }
  });
});
