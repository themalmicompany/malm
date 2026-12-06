import { z } from 'zod';

/** Non-secret routing data. The credential is resolved only in the proxy container. */
export const httpMcpForwarderSchema = z
  .object({
    url: z.url().refine((value) => {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    }, 'MCP URL must use HTTP(S) without embedded credentials.'),
    header: z
      .string()
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u)
      .refine(
        (value) =>
          ![
            'host',
            'connection',
            'content-length',
            'transfer-encoding',
            'accept',
            'content-type',
            'mcp-session-id',
            'mcp-protocol-version',
            'last-event-id',
          ].includes(value.toLowerCase()),
        'Use an authentication header, not an HTTP transport or MCP session header.',
      ),
    key_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
    prefix: z
      .string()
      .regex(/^[^\r\n]*$/u)
      .optional(),
  })
  .strict();
