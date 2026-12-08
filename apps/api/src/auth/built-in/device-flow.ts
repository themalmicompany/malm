import type { BetterAuthPlugin } from 'better-auth';
import { APIError } from 'better-auth/api';
import { deviceAuthorization } from 'better-auth/plugins';
import { deviceCodeFields } from './auth-fields.ts';
import { CLI_CLIENT_ID } from './cli-token.ts';

// RFC 8628 code creation and polling. The 5 s interval, 30 minute code
// lifetime and single client id match the CLI contract; approval and issuance
// live in `cliPlugin`, which replaces the plugin's session-token endpoints.
export const deviceFlow = (): BetterAuthPlugin =>
  deviceAuthorization({
    interval: '5s',
    expiresIn: '30m',
    validateClient: (clientId: string) => clientId === CLI_CLIENT_ID,
    // The grant declares our extra column so the plugin's model returns it with
    // the consumed code; the hooks stay inert because `cli.ts` owns approval.
    grant: {
      requestSchemaFields: {},
      deviceCodeSchemaFields: { organizationId: { type: 'string', required: false } },
      // The plugin would store a caller-supplied `user_id`; only approval sets the user.
      authorizeRequest: ({ request }: { request: { user_id?: string | undefined } }) => {
        if (request.user_id !== undefined) {
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_request',
            error_description: 'user_id is not accepted',
          });
        }
        return undefined;
      },
      assertSessionRedemption: () => undefined,
      getVerificationContext: () => undefined,
    },
    schema: { deviceCode: { fields: deviceCodeFields } },
  });
