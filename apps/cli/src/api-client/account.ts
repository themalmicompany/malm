import type { AccountIdentity } from '@malm/contracts';
import { originArguments } from './account-guidance.ts';
import type { loadAccount } from './saved-account.ts';

export { accountGuidance, accountOptionArguments } from './account-guidance.ts';
export { loadAccount, profileEntryName, whoAmI } from './saved-account.ts';
export { loginAccount, logoutAccount, saveAccount } from './account-login.ts';

/** Human label for the credential behind `whoami` and `login`: who, not just the organization. */
export const accountIdentityLine = (identity: AccountIdentity): string =>
  identity.actor.kind === 'user'
    ? `${identity.email ?? identity.username ?? identity.actor.id}${
        identity.role ? ` (${identity.role})` : ''
      }`
    : `API key ${identity.actor.id}`;

export const accountArguments = (
  account: Pick<Awaited<ReturnType<typeof loadAccount>>, 'origin' | 'profile' | 'identity'>,
) => originArguments(account.origin, account.profile, account.identity.organization.id);
