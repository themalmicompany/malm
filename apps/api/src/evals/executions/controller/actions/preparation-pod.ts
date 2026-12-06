import { createHash } from 'node:crypto';

/**
 * The one owner of the deterministic preparation pod name. The controller creates
 * the pod and ownership validates a recorded deletion against the same name.
 */
export const controllerPreparationPodName = (unit: string) =>
  'preparation-' + createHash('sha256').update(unit).digest('hex').slice(0, 32);
