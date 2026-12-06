import { z } from 'zod';

const text = z.string().min(1);
const labels = z.object({ 'com.malm.evaluation-run': text }).strict();
const main = z
  .object({ labels, image: text.optional(), environment: z.record(text, text).optional() })
  .strict();
const boundedMain = main
  .extend({
    cpus: z.literal(0.5),
    mem_limit: z.literal(1024 ** 3),
    memswap_limit: z.literal(1024 ** 3),
    pids_limit: z.literal(64),
    restart: z.literal('no'),
    user: z.literal('1000:1000'),
    privileged: z.literal(false),
    read_only: z.literal(true),
    cap_drop: z.tuple([z.literal('ALL')]),
    cap_add: z.tuple([z.literal('CHOWN'), z.literal('DAC_OVERRIDE')]),
    security_opt: z.union([
      z.tuple([z.literal('no-new-privileges:true')]),
      z.tuple([z.literal('no-new-privileges:true'), z.literal('apparmor=malm-trial-v1')]),
    ]),
    pid: z.literal(''),
    ipc: z.literal('private'),
    cgroup: z.literal('private'),
    entrypoint: z.tuple([]),
    logging: z
      .object({
        driver: z.literal('json-file'),
        options: z
          .object({
            'max-size': z.literal('1m'),
            'max-file': z.literal('2'),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const evalMcpForwarderComposeSchema = z
  .object({
    services: z
      .object({
        main: z.union([main, boundedMain]),
        'mcp-forwarder': z
          .object({
            labels,
            image: text,
            command: z.tuple([z.literal('node'), z.literal('/malm/mcp-forwarder.mjs')]),
            volumes: z.array(text).min(1),
            environment: z.object({ MALM_MCP_ROUTE: text }).catchall(text),
          })
          .strict()
          .optional(),
      })
      .strict(),
  })
  .strict();
