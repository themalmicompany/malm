import type { FastifyReply } from 'fastify';
import { sendPage, type HtmlPage } from './page-shell.ts';

/**
 * The only account-creation UI: an invitation is bound to the invited email, so
 * accepting it is what authorizes the new account, which is created by
 * `POST /api/auth/invitation/register` (no email in the form). A signed-in
 * visitor sees the organization, role and inviter before choosing; a different
 * signed-in email is refused by the server and told to sign out.
 */
const acceptInvitationPage: HtmlPage = {
  title: 'Accept your invitation',
  body: `      <h1>Join your organization</h1>
      <p class="lede">Accept the invitation to use Malm with your organization.</p>
      <div id="status" class="status" role="status" aria-live="polite"></div>
      <noscript>
        <p class="status error">This page needs JavaScript. Enable it and reload.</p>
      </noscript>

      <section id="invitation-section" aria-labelledby="invitation-heading" hidden>
        <h2 id="invitation-heading" tabindex="-1">Your invitation</h2>
        <dl>
          <dt>Organization</dt>
          <dd id="invitation-organization"></dd>
          <dt>Role</dt>
          <dd id="invitation-role"></dd>
          <dt>Invited by</dt>
          <dd id="invitation-inviter"></dd>
          <dt>Invited email</dt>
          <dd id="invitation-email"></dd>
        </dl>
        <div class="actions">
          <button type="button" id="accept-button">Accept</button>
          <button type="button" id="decline-button" class="secondary">Decline</button>
        </div>
      </section>

      <section id="signed-out-section" aria-labelledby="sign-in-heading" hidden>
        <h2 id="sign-in-heading">Sign in</h2>
        <p>Sign in with the email address this invitation was sent to.</p>
        <form id="sign-in-form" method="post">
          <label for="email">Email</label>
          <input id="email" name="email" type="email" autocomplete="username" required />
          <label for="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autocomplete="current-password"
            required
          />
          <button type="submit" id="sign-in-button">Sign in</button>
        </form>

        <h3 id="sign-up-heading">Create your account</h3>
        <p class="hint">New to Malm? Create an account for the email this invitation was sent to.</p>
        <form id="sign-up-form" method="post" aria-labelledby="sign-up-heading">
          <label for="sign-up-name">Name</label>
          <input id="sign-up-name" name="name" type="text" autocomplete="name" required />
          <label for="sign-up-password">Password</label>
          <input
            id="sign-up-password"
            name="password"
            type="password"
            autocomplete="new-password"
            minlength="8"
            required
          />
          <button type="submit" id="sign-up-button">Create account</button>
        </form>
      </section>

      <section id="wrong-account-section" aria-labelledby="wrong-account-heading" hidden>
        <h2 id="wrong-account-heading" tabindex="-1">This invitation belongs to another account</h2>
        <p>
          You are signed in as <span id="wrong-account-email"></span>. Sign out and sign in with the
          email address this invitation was sent to.
        </p>
        <button type="button" id="wrong-account-sign-out" class="secondary">Sign out</button>
      </section>

      <section id="already-member-section" aria-labelledby="already-member-heading" hidden>
        <h2 id="already-member-heading" tabindex="-1">You are already a member</h2>
        <p>You already belong to <span id="already-member-organization"></span>.</p>
        <p><a href="/members">Go to your organization members</a></p>
      </section>

      <section id="invalid-section" aria-labelledby="invalid-heading" hidden>
        <h2 id="invalid-heading" tabindex="-1">This invitation is invalid, expired or cancelled</h2>
        <p>Ask your organization admin for a new invitation.</p>
        <p id="invalid-members-link" hidden>
          If you already accepted it, <a href="/members">go to your organization members</a>.
        </p>
      </section>

      <section id="done-section" aria-labelledby="done-heading" hidden>
        <h2 id="done-heading" tabindex="-1">Invitation declined</h2>
        <p>You did not join the organization. You can close this page.</p>
      </section>`,
  script: `        var invitationId = new URLSearchParams(window.location.search).get('id');
        var state = { user: null };
        var invitationSection = document.getElementById('invitation-section');
        var signedOutSection = document.getElementById('signed-out-section');
        var wrongAccountSection = document.getElementById('wrong-account-section');
        var alreadyMemberSection = document.getElementById('already-member-section');
        var invalidSection = document.getElementById('invalid-section');
        var invalidMembersLink = document.getElementById('invalid-members-link');
        var doneSection = document.getElementById('done-section');
        var invitationHeading = document.getElementById('invitation-heading');
        var invitationOrganization = document.getElementById('invitation-organization');
        var invitationRole = document.getElementById('invitation-role');
        var invitationInviter = document.getElementById('invitation-inviter');
        var invitationEmail = document.getElementById('invitation-email');
        var acceptButton = document.getElementById('accept-button');
        var declineButton = document.getElementById('decline-button');
        var signInForm = document.getElementById('sign-in-form');
        var signInButton = document.getElementById('sign-in-button');
        var emailInput = document.getElementById('email');
        var passwordInput = document.getElementById('password');
        var signUpForm = document.getElementById('sign-up-form');
        var signUpButton = document.getElementById('sign-up-button');
        var signUpNameInput = document.getElementById('sign-up-name');
        var signUpPasswordInput = document.getElementById('sign-up-password');
        var wrongAccountEmail = document.getElementById('wrong-account-email');
        var wrongAccountSignOut = document.getElementById('wrong-account-sign-out');
        var alreadyMemberOrganization = document.getElementById('already-member-organization');
        var wrongAccountHeading = document.getElementById('wrong-account-heading');
        var alreadyMemberHeading = document.getElementById('already-member-heading');
        var invalidHeading = document.getElementById('invalid-heading');
        var doneHeading = document.getElementById('done-heading');
        var messages = {
          rateLimited: 'Too many attempts. Wait a few minutes, then try again.',
          sessionExpired: 'Your session expired. Sign in again.',
          wrongAccount:
            'This invitation belongs to another account. Sign out and sign in with the invited email address.',
          invalid:
            'This invitation has expired or was cancelled. Ask your organization admin for a new invitation.',
          generic: 'Something went wrong. Reload the page and try again.'
        };

        function sections() {
          return [
            invitationSection,
            signedOutSection,
            wrongAccountSection,
            alreadyMemberSection,
            invalidSection,
            doneSection
          ];
        }

        function show(section) {
          sections().forEach(function (item) {
            item.hidden = item !== section;
          });
          var heading =
            section === invitationSection
              ? invitationHeading
              : section === wrongAccountSection
                ? wrongAccountHeading
                : section === alreadyMemberSection
                  ? alreadyMemberHeading
                  : section === invalidSection
                    ? invalidHeading
                    : section === doneSection
                      ? doneHeading
                      : undefined;
          if (heading) heading.focus();
          if (section === signedOutSection) emailInput.focus();
        }

        function roleLabel(role) {
          return String(role || '')
            .split(',')
            .map(function (part) { return part.trim(); })
            .filter(Boolean)
            .join(', ');
        }

        function invalidate(message) {
          setStatus(message, 'error');
          show(invalidSection);
        }

        function showWrongAccount(user) {
          wrongAccountEmail.textContent = user && user.email ? user.email : 'another account';
          setStatus('', '');
          show(wrongAccountSection);
        }

        function wrongRecipient(result) {
          var code = bodyCode(result);
          return (
            code === 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION' ||
            code === 'EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION' ||
            code === 'EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION'
          );
        }

        function failure(result, user) {
          if (result.status === 401) {
            setStatus(messages.sessionExpired, 'error');
            show(signedOutSection);
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            return;
          }
          if (wrongRecipient(result)) {
            showWrongAccount(user || state.user);
            return;
          }
          if (bodyCode(result) === 'INVITATION_NOT_FOUND') {
            invalidate(messages.invalid);
            // An accepted invitation is no longer found; point a member at their organization.
            if (user || state.user) {
              request('/api/auth/organization/list').then(function (memberships) {
                invalidMembersLink.hidden = !(
                  memberships.ok && Array.isArray(memberships.body) && memberships.body.length > 0
                );
              });
            }
            return;
          }
          if (bodyCode(result) === 'INVALID_ORIGIN') {
            setStatus('Your browser blocked the request. Reload the page and try again.', 'error');
            return;
          }
          setStatus(bodyMessage(result) || messages.generic, 'error');
        }

        async function loadInvitation(user) {
          state.user = user;
          setStatus('Checking your invitation…', '');
          var result = await request(
            '/api/auth/organization/get-invitation?id=' + encodeURIComponent(invitationId)
          );
          if (!result.ok) {
            failure(result, user);
            return;
          }
          var invitation = result.body;
          invitationOrganization.textContent = invitation.organizationName;
          invitationRole.textContent = roleLabel(invitation.role);
          invitationInviter.textContent = invitation.inviterEmail;
          invitationEmail.textContent = invitation.email;
          var memberships = await request('/api/auth/organization/list');
          if (
            memberships.ok &&
            Array.isArray(memberships.body) &&
            memberships.body.some(function (organization) {
              return organization.id === invitation.organizationId;
            })
          ) {
            alreadyMemberOrganization.textContent = invitation.organizationName;
            setStatus('', 'ok');
            show(alreadyMemberSection);
            return;
          }
          setStatus('', '');
          show(invitationSection);
        }

        async function begin() {
          if (!invitationId || !/^[A-Za-z0-9_-]{8,128}$/.test(invitationId)) {
            invalidate('This invitation link is incomplete. Ask your organization admin for a new invitation.');
            return;
          }
          setStatus('Checking your session…', '');
          var result = await request('/api/auth/get-session');
          if (result.status === 200 && result.body && result.body.user) {
            await loadInvitation(result.body.user);
            return;
          }
          setStatus('', '');
          show(signedOutSection);
        }

        async function signIn(email, password) {
          setStatus('Signing in…', '');
          var result = await post('/api/auth/sign-in/email', { email: email, password: password });
          if (result.ok && result.body && result.body.user) {
            await loadInvitation(result.body.user);
            return;
          }
          if (result.status === 423) {
            setStatus(bodyMessage(result) || 'Too many failed sign-in attempts. Wait and try again.', 'error');
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            return;
          }
          if (result.status === 401) {
            setStatus(
              'That email and password did not match. If you do not have an account, create one with the invited email.',
              'error'
            );
            return;
          }
          setStatus(bodyMessage(result) || messages.generic, 'error');
        }

        signInForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          signInButton.disabled = true;
          await signIn(emailInput.value.trim(), passwordInput.value);
          signInButton.disabled = false;
          passwordInput.value = '';
        });

        signUpForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var newPassword = signUpPasswordInput.value;
          if (newPassword.length < 8) {
            setStatus('Use at least 8 characters.', 'error');
            signUpPasswordInput.focus();
            return;
          }
          signUpButton.disabled = true;
          setStatus('Creating your account…', '');
          var result = await post('/api/auth/invitation/register', {
            invitationId: invitationId,
            name: signUpNameInput.value.trim(),
            password: newPassword
          });
          signUpButton.disabled = false;
          signUpPasswordInput.value = '';
          if (result.ok && result.body && result.body.user) {
            window.location.assign('/members');
            return;
          }
          if (bodyCode(result) === 'ACCOUNT_ALREADY_EXISTS') {
            setStatus('An account already exists for this email. Sign in instead.', 'error');
            return;
          }
          if (bodyCode(result) === 'INVITATION_NOT_FOUND' || bodyCode(result) === 'ORGANIZATION_NOT_FOUND') {
            invalidate(messages.invalid);
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            return;
          }
          setStatus(bodyMessage(result) || messages.generic, 'error');
        });

        acceptButton.addEventListener('click', async function () {
          acceptButton.disabled = true;
          declineButton.disabled = true;
          setStatus('Accepting…', '');
          var result = await post('/api/auth/organization/accept-invitation', {
            invitationId: invitationId
          });
          acceptButton.disabled = false;
          declineButton.disabled = false;
          if (result.ok) {
            window.location.assign('/members');
            return;
          }
          failure(result);
        });

        declineButton.addEventListener('click', async function () {
          acceptButton.disabled = true;
          declineButton.disabled = true;
          setStatus('Declining…', '');
          var result = await post('/api/auth/organization/reject-invitation', {
            invitationId: invitationId
          });
          acceptButton.disabled = false;
          declineButton.disabled = false;
          if (result.ok) {
            setStatus('', 'ok');
            show(doneSection);
            return;
          }
          failure(result);
        });

        wrongAccountSignOut.addEventListener('click', async function () {
          wrongAccountSignOut.disabled = true;
          setStatus('Signing out…', '');
          var result = await post('/api/auth/sign-out', {});
          wrongAccountSignOut.disabled = false;
          if (!result.ok) {
            setStatus(messages.generic, 'error');
            return;
          }
          state.user = null;
          setStatus('Signed out. Sign in with the invited email address.', 'ok');
          show(signedOutSection);
        });

        begin();`,
};

/** Sends the page with its per-response nonce and headers. */
export const sendAcceptInvitationPage = (reply: FastifyReply) =>
  sendPage(reply, acceptInvitationPage);
