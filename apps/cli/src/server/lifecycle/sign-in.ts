import { saveDeviceLogin } from '../../api-client/account-login.ts';
import { passwordLogin } from '../../api-client/password-login.ts';

type GeneratedAdmin = { email: string; password: string; organizationId: string };

/**
 * Signs this CLI in as the admin it just created, with the same saved sign-in
 * `malm login` writes. A missing keychain or a refused sign-in never fails `up`:
 * the admin exists and its password is about to be shown, so the result says how
 * to sign in instead.
 */
export const signInAsAdmin = async (
  origin: string,
  admin: GeneratedAdmin,
): Promise<{ signed_in: true } | { signed_in: false; warning: string }> => {
  try {
    const { assertCredentialStoreUsable } = await import('../../credentials/credentials.ts');
    await assertCredentialStoreUsable();
    const device = await passwordLogin(origin, admin);
    await saveDeviceLogin(
      { apiOrigin: origin, profile: 'default', allowLoopbackHttp: true },
      { origin, device },
    );
    return { signed_in: true };
  } catch (error) {
    return {
      signed_in: false,
      warning: `This CLI is not signed in (${error instanceof Error ? error.message : 'sign-in failed'}). Run malm login once a credential store is available.`,
    };
  }
};
