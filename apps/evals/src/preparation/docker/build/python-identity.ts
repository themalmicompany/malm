/**
 * Python package identity re-check run by the builder after the offline solve.
 *
 * The proof stage writes the installed distribution's `{name, version}` from
 * `METADATA`; the builder then re-confirms it against the request, exactly as
 * the npm/go/rust identities are re-checked, so a solve that returned the wrong
 * distribution fails the build rather than being accepted.
 */

/** PEP 503 name normalisation: lowercase, collapse runs of `-_.` to a single `-`. */
export const normalisePep503 = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** True when the proof-stage identity matches the requested package and version. */
export const verifyPythonIdentity = (
  confirmed: { name: string; version: string },
  requested: { package: string; version: string },
) =>
  normalisePep503(confirmed.name) === normalisePep503(requested.package) &&
  confirmed.version === requested.version;
