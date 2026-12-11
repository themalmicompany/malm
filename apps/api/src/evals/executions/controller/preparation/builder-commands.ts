import { preparationLocalSourcePath } from '@malm/eval-contracts';

export const basePath = '/builder/base.tar.gz';
const requestPath = '/builder/request.json';
export const builderOutputDirectory = '/builder/outputs';
/** Exit codes for a builder stream that stopped before its declared byte count. */
export const baseTruncatedExit = 124;
export const requestTruncatedExit = 123;

// The sealed builder entry proves its own runtime before running the producer.
export const builderManifestPath = '/opt/malm/eval/build-manifest.json';
const builderEntrypoint = '/opt/malm/eval/dist/preparation-builder.js';
// Stable exit code the sealed entry emits when the image lacks the Malm runtime.
export const builderRuntimeMissingExit = 125;
/** 128 + SIGKILL: in practice the memory cgroup, though an eviction looks the same. */
export const builderKilledExit = 137;

/**
 * The sealed runtime base receiver. `cat` is forked so the shell waits for it:
 * when the exec session's own process reads stdin, kubectl cuts the stream short
 * and still exits 0 (FOUND-324 proof: 50 MB in, 32 KB stored). The exact byte
 * count the registry exported then proves the whole stream arrived.
 */
export const builderBaseCommand = (bytes: number): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    'umask 077',
    'set -C',
    `cat > ${basePath}`,
    `actual="$(wc -c < ${basePath})"`,
    `test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit ${String(baseTruncatedExit)}; }`,
  ].join('\n'),
  'base',
  String(bytes),
];

/**
 * The manifest-check shell script, with the manifest and entrypoint paths
 * parameterized so a test can run it against a temporary directory. Production
 * uses the fixed paths above; a missing manifest exits 125 and a differing
 * checksum exits 126. The request is read by a forked `cat` for the same reason
 * as the base; the producer reads the verified file, not the session's stdin.
 */
export const builderRuntimeScript = ({
  manifestPath = builderManifestPath,
  entrypoint = builderEntrypoint,
  runtimeSha256,
  requestBytes,
}: {
  manifestPath?: string;
  entrypoint?: string;
  runtimeSha256: string;
  requestBytes: number;
}): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    `test -r ${manifestPath} || { echo "the preparation builder image lacks the sealed Malm runtime manifest" >&2; exit ${String(builderRuntimeMissingExit)}; }`,
    `actual="$(sha256sum ${manifestPath})"`,
    'test "${actual%% *}" = "$1" || { echo "the preparation builder runtime manifest checksum differs" >&2; exit 126; }',
    `cat > ${requestPath}`,
    `received="$(wc -c < ${requestPath})"`,
    `test "$received" = "$2" || { echo "expected $2 bytes, received $received" >&2; exit ${String(requestTruncatedExit)}; }`,
    `exec node ${entrypoint} < ${requestPath}`,
  ].join('\n'),
  'prepare',
  runtimeSha256,
  String(requestBytes),
];

/** The sealed entry the controller execs into the builder: verify the runtime
 * manifest checksum, then run the producer. A missing manifest fails closed
 * with the stable exit code above instead of an ambiguous shell failure. */
export const builderRuntimeCommand = (runtimeSha256: string, requestBytes: number): string[] =>
  builderRuntimeScript({ runtimeSha256, requestBytes });

/** The staged local receiver forks its reader and proves the exact byte count,
 * like the sealed runtime base, so kubectl cutting the stream short is caught. */
export const builderLocalSourceCommand = (bytes: number): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    'umask 077',
    'set -C',
    `cat > ${preparationLocalSourcePath}`,
    `actual="$(wc -c < ${preparationLocalSourcePath})"`,
    `test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit ${String(baseTruncatedExit)}; }`,
  ].join('\n'),
  'local-source',
  String(bytes),
];
