import { z } from 'zod';

const redisContainerShape = {
  name: z.string().regex(/^malm-test-model-redis-[a-f0-9-]{36}$/u),
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  owner: z.string().min(20).max(200),
};

// The Redis container runs either in the local k3s control VM (over SSH) or on this host's Docker, as in CI.
export const modelTestRedisControlSchema = z.union([
  z.strictObject({
    ssh_config: z.string().startsWith('/Users/').endsWith('/malm-k3s-control/ssh.config'),
    host: z.literal('lima-malm-k3s-control'),
    ...redisContainerShape,
  }),
  z.strictObject(redisContainerShape),
]);
