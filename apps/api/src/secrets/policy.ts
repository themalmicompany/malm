import { ApiError } from '@malm/contracts';

/** The one error every unapproved or unavailable credential reports. */
export const secretUnavailable = () =>
  new ApiError(
    409,
    'SECRET_VERSION_UNAVAILABLE',
    'The approved credential version is unavailable.',
  );
