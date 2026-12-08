import { basename, join, resolve } from 'node:path';
import {
  controllerRuntimeGroupId,
  controllerComputeWorkspace,
  computeCaptureDirectory,
} from '@malm/eval-contracts';
import { collectionSchema, trialCollectionSchema, CaptureError } from './capture.schema.ts';
import type { Collection, TrialCollection } from './capture.schema.ts';

export const invalid = () => new CaptureError('TRIAL_CHECKPOINT_SCOPE_INVALID');

type Request = Collection | TrialCollection;
type Group = NonNullable<TrialCollection['runtime_group']>;

/** The validated invocation and the runtime group it belongs to, if any. */
export type CaptureScope = {
  request: Request;
  identity: Request['identity'];
  group: Group | undefined;
  groupTrial: Request['selected_trials'][number] | undefined;
};

const controllerRuntimeDirectory = (request: TrialCollection, group: Group | undefined) =>
  join(
    request.controller_directory,
    ...(group
      ? ['groups', request.identity.execution_id, controllerRuntimeGroupId(group)]
      : [
          'runs',
          request.identity.execution_id,
          request.identity.trial_id,
          String(request.identity.attempt),
        ]),
    'runtime',
    'run',
  );

const expectedDirectory = (request: Request, group: Group | undefined) => {
  const { identity } = request;
  if (!('controller_directory' in request)) {
    return `/var/lib/malm/work/orgs/${identity.org_id}/evaluations/${identity.evaluation_id}/executions/${identity.execution_id}/epochs/${String(identity.owner_epoch)}`;
  }
  return request.compute_workspace === true
    ? join(controllerComputeWorkspace, 'run')
    : controllerRuntimeDirectory(request, group);
};

const expectedSpool = (request: Request) => {
  if (!('controller_directory' in request)) {
    return undefined;
  }
  return request.compute_workspace === true
    ? join(computeCaptureDirectory(request.identity), 'checkpoint')
    : join(
        request.controller_directory,
        'runs',
        request.identity.execution_id,
        request.identity.trial_id,
        String(request.identity.attempt),
        'capture-runtime',
        'checkpoint',
      );
};

const foreignControllerDirectory = (request: Request) => {
  if (!('controller_directory' in request)) {
    return false;
  }
  if (request.compute_workspace === true) {
    return request.controller_directory !== controllerComputeWorkspace;
  }
  return (
    resolve(request.controller_directory) !== request.controller_directory ||
    (request.controller_directory !== '/var/lib/malm-controller' &&
      basename(request.controller_directory) !== request.identity.controller_id)
  );
};

const outsideGroup = (group: Group, identity: Request['identity']) =>
  !('controller_id' in identity) ||
  !group.some(
    (scope) =>
      scope.org_id === identity.org_id &&
      scope.execution_id === identity.execution_id &&
      scope.request_id === identity.request_id &&
      scope.controller_id === identity.controller_id &&
      scope.controller_epoch === identity.controller_epoch &&
      scope.trial_id === identity.trial_id &&
      scope.attempt === identity.attempt,
  );

const unsafeSpool = (request: Request) =>
  resolve(request.spool_directory) !== request.spool_directory ||
  request.spool_directory.startsWith(`${request.directory}/`) ||
  request.spool_directory === request.directory;

const duplicateTrials = (request: Request) =>
  new Set(request.selected_trials.map((trial) => trial.trial_id)).size !==
  request.selected_trials.length;

const misplaced = (request: Request, group: Group | undefined) => {
  const spool = expectedSpool(request);
  return (
    foreignControllerDirectory(request) ||
    request.directory !== expectedDirectory(request, group) ||
    Boolean(spool && request.spool_directory !== spool)
  );
};

const parseRequest = (input: Request): Request =>
  'controller_directory' in input
    ? trialCollectionSchema.parse(input)
    : collectionSchema.parse(input);

/** Parses the invocation and refuses any path or member outside the owned attempt. */
export const captureScope = (input: Request): CaptureScope => {
  const request = parseRequest(input);
  const group = 'controller_directory' in request ? request.runtime_group : undefined;
  if (
    misplaced(request, group) ||
    (group && outsideGroup(group, request.identity)) ||
    unsafeSpool(request) ||
    duplicateTrials(request)
  ) {
    throw invalid();
  }
  return {
    request,
    identity: request.identity,
    group,
    groupTrial: group ? request.selected_trials[0] : undefined,
  };
};
