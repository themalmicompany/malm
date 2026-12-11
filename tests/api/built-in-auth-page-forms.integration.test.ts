import { expect, test } from 'vitest';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useBuiltInAuthServer, fetchPage, origin } from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

test.skipIf(!dbUrl)(
  'each page renders its own forms and the invitation-only sign-up rule',
  async () => {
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

test.skipIf(!dbUrl)(
  'the API serves the approval page with a strict policy and a per-response nonce',
  async () => {
    const response = await fetch(`${origin}/device`);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy') ?? '';
    const nonce = /'nonce-([^']+)'/u.exec(csp)?.[1];
    if (!nonce) {
      throw new Error(`No CSP nonce in ${csp}`);
    }
    expect({
      status: response.status,
      contentType: response.headers.get('content-type'),
      cacheControl: response.headers.get('cache-control'),
      frameOptions: response.headers.get('x-frame-options'),
      referrerPolicy: response.headers.get('referrer-policy'),
      contentTypeOptions: response.headers.get('x-content-type-options'),
    }).toStrictEqual({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'no-store',
      frameOptions: 'DENY',
      referrerPolicy: 'no-referrer',
      contentTypeOptions: 'nosniff',
    });
    expect(csp).toStrictEqual(
      [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    );
    const second = await fetch(`${origin}/device`);
    await second.text();
    expect(second.headers.get('content-security-policy')).not.toContain(nonce);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('<form id="sign-in-form"');
    expect(html).toContain('Ask your organization admin for an invitation');
    expect(html).toContain('this code matches your terminal');
  },
);
