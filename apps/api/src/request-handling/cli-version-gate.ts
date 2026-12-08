import type { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';
import { ApiError, cliVersionUnsupportedCode } from '@malm/contracts';
import { compareCliVersions, parseCliVersion } from '../cli-version.ts';
import { cliVersionSchema } from '../cli-version.schema.ts';
import { routeAccessSchema } from './request.schema.ts';

const exemptAccess = new Set([
  'internal',
  'public',
  'oauth_callback',
  'browser_session',
  'built_in_auth',
  'html_page',
]);

/**
 * The public onRequest hook refusing CLIs older than the configured minimum, or
 * undefined when no minimum is set. Parses the minimum at once so an invalid
 * value fails startup.
 */
export const minimumCliVersionGate = (configured: string | undefined) => {
  const minimumCliVersion =
    configured === undefined ? undefined : cliVersionSchema.parse(configured);
  const minimumCliVersionParts =
    minimumCliVersion === undefined ? undefined : parseCliVersion(minimumCliVersion);
  if (minimumCliVersion === undefined || minimumCliVersionParts === undefined) {
    return undefined;
  }
  return (request: FastifyRequest, _reply: FastifyReply, done: HookHandlerDoneFunction) => {
    if (
      !request.routeOptions.url ||
      exemptAccess.has(routeAccessSchema.parse(request.routeOptions.config).access)
    ) {
      done();
      return;
    }
    const header = request.headers['malm-cli-version'];
    const headerValue = typeof header === 'string' ? header : undefined;
    const requestVersion = headerValue === undefined ? undefined : parseCliVersion(headerValue);
    if (
      headerValue !== undefined &&
      requestVersion !== undefined &&
      compareCliVersions(requestVersion, minimumCliVersionParts) < 0
    ) {
      done(
        new ApiError(
          426,
          cliVersionUnsupportedCode,
          `The Malm CLI ${headerValue} is older than the minimum supported version ${minimumCliVersion}.`,
          {
            hint: `Install Malm CLI ${minimumCliVersion} or later.`,
            details: {
              cli_version: headerValue,
              minimum_cli_version: minimumCliVersion,
            },
          },
        ),
      );
      return;
    }
    done();
  };
};
