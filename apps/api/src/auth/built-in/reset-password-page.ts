import type { FastifyReply } from 'fastify';
import { sendPage, type HtmlPage } from './page-shell.ts';

/**
 * Sets a password from `create-admin`'s set-password link or `reset-link`'s
 * reset link. Both carry one Better Auth `reset-password:<token>` verification
 * row, which is single use and valid for one hour. The token is the proof, so
 * the page needs no session and never puts it in storage.
 */
const resetPasswordPage: HtmlPage = {
  title: 'Set a new password',
  body: `      <h1>Set a new password</h1>
      <p class="lede">Choose a password for your Malm account.</p>
      <div id="status" class="status" role="status" aria-live="polite"></div>
      <noscript>
        <p class="status error">This page needs JavaScript. Enable it and reload.</p>
      </noscript>

      <section id="reset-section" aria-labelledby="reset-heading" hidden>
        <h2 id="reset-heading">New password</h2>
        <form id="reset-form" method="post">
          <label for="new-password">New password</label>
          <input
            id="new-password"
            name="new_password"
            type="password"
            autocomplete="new-password"
            minlength="8"
            required
          />
          <label for="confirm-password">Confirm new password</label>
          <input
            id="confirm-password"
            name="confirm_password"
            type="password"
            autocomplete="new-password"
            minlength="8"
            required
          />
          <button type="submit" id="reset-button">Set password</button>
        </form>
        <p class="hint">Use at least 8 characters. Setting the password signs out any older sessions.</p>
      </section>

      <section id="invalid-section" aria-labelledby="invalid-heading" hidden>
        <h2 id="invalid-heading" tabindex="-1">This link is invalid or has expired</h2>
        <p>Ask your organization admin for a new password link.</p>
      </section>`,
  script: `        var resetSection = document.getElementById('reset-section');
        var invalidSection = document.getElementById('invalid-section');
        var resetForm = document.getElementById('reset-form');
        var resetButton = document.getElementById('reset-button');
        var newPasswordInput = document.getElementById('new-password');
        var confirmPasswordInput = document.getElementById('confirm-password');
        var invalidHeading = document.getElementById('invalid-heading');
        var token = new URLSearchParams(window.location.search).get('token');
        // Drop the token from the address bar and history once it is read.
        window.history.replaceState(null, '', window.location.pathname);

        function show(section) {
          resetSection.hidden = section !== resetSection;
          invalidSection.hidden = section !== invalidSection;
          if (section === resetSection) newPasswordInput.focus();
          if (section === invalidSection) invalidHeading.focus();
        }

        function invalidate(message) {
          setStatus(message, 'error');
          show(invalidSection);
        }

        resetForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var newPassword = newPasswordInput.value;
          if (newPassword.length < 8) {
            setStatus('Use at least 8 characters.', 'error');
            newPasswordInput.focus();
            return;
          }
          if (newPassword !== confirmPasswordInput.value) {
            setStatus('The two passwords do not match.', 'error');
            confirmPasswordInput.focus();
            return;
          }
          resetButton.disabled = true;
          setStatus('Setting your password…', '');
          var result = await post('/api/auth/reset-password', {
            newPassword: newPassword,
            token: token
          });
          resetButton.disabled = false;
          if (result.ok) {
            window.location.assign('/sign-in');
            return;
          }
          confirmPasswordInput.value = '';
          if (result.status === 400 && bodyCode(result) === 'INVALID_TOKEN') {
            invalidate('This link is invalid or has expired. Ask your organization admin for a new one.');
            return;
          }
          if (result.status === 429) {
            setStatus('Too many attempts. Wait a few minutes, then try again.', 'error');
          } else {
            setStatus(bodyMessage(result) || 'Something went wrong. Try again.', 'error');
          }
          confirmPasswordInput.focus();
        });

        if (!token || !/^[A-Za-z0-9_-]{8,128}$/.test(token)) {
          invalidate('This link is incomplete. Ask your organization admin for a new link.');
        } else {
          setStatus('', '');
          show(resetSection);
        }`,
};

/** Sends the page with its per-response nonce and headers. */
export const sendResetPasswordPage = (reply: FastifyReply) => sendPage(reply, resetPasswordPage);
