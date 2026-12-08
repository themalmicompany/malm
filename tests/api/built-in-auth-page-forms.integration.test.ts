import { expect, test } from 'vitest';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useBuiltInAuthServer, fetchPage } from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

test.skipIf(!dbUrl)(
  'each page renders its own forms and the invitation-only sign-up rule',
  async () => {
    const device = await fetchPage('/device');
    expect(device.html).toContain('id="sign-in-form"');
    expect(device.html).toContain(
      "Use your account's email and password. On a new local server, the admin sets the password through the one-time link malm server up printed.",
    );

    const signIn = await fetchPage('/sign-in');
    expect(signIn.html).toContain('id="sign-in-form"');
    expect(signIn.html).toContain('id="sign-out-button"');
    expect(signIn.html).toContain('Open its link to create your account.');
    expect(signIn.html).not.toContain('id="sign-up-form"');

    const reset = await fetchPage('/reset-password');
    expect(reset.html).toContain('id="reset-form"');
    expect(reset.html).toContain('id="new-password"');
    expect(reset.html).toContain('id="confirm-password"');
    expect(reset.html).toContain('This link is invalid or has expired');

    const invitation = await fetchPage('/accept-invitation');
    expect(invitation.html).toContain('id="accept-button"');
    expect(invitation.html).toContain('id="decline-button"');
    expect(invitation.html).toContain('id="sign-up-form"');
    expect(invitation.html).toContain('This invitation belongs to another account');

    const members = await fetchPage('/members');
    expect(members.html).toContain('<caption>Members</caption>');
    expect(members.html).toContain('id="organization-select"');
    expect(members.html).toContain('id="sign-out-button"');
    expect(members.html).toContain('Ask your organization admin for an invitation');
  },
);
