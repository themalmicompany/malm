import type { FastifyReply } from 'fastify';
import { sendPage, type HtmlPage } from './page-shell.ts';

/**
 * One self-contained document: no framework, no build step and no external
 * asset. The script never writes markup, only text, and every value it displays
 * comes from the device status endpoint or the organization list.
 */
const devicePage: HtmlPage = {
  title: 'Approve Malm CLI login',
  body: `      <h1>Approve Malm CLI login</h1>
      <p class="lede">
        Sign in, check the code, then approve the organization the CLI should use.
      </p>
      <div id="status" class="status" role="status" aria-live="polite"></div>
      <noscript>
        <p class="status error">This page needs JavaScript. Enable it and reload.</p>
      </noscript>

      <section id="code-section" aria-labelledby="code-heading" hidden>
        <h2 id="code-heading">Enter the code</h2>
        <p>Find the code in your terminal and enter it here.</p>
        <form id="code-form" method="post">
          <label for="user-code">Code</label>
          <input
            id="user-code"
            name="user_code"
            type="text"
            autocomplete="one-time-code"
            autocapitalize="characters"
            spellcheck="false"
            required
          />
          <button type="submit">Continue</button>
        </form>
      </section>

      <section id="sign-in-section" aria-labelledby="sign-in-heading" hidden>
        <h2 id="sign-in-heading">Sign in</h2>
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
        <p class="hint">No account yet? Ask your organization admin for an invitation.</p>
      </section>

      <section id="request-section" aria-labelledby="request-heading" hidden>
        <h2 id="request-heading">Confirm access</h2>
        <dl>
          <dt>Code</dt>
          <dd><code id="request-code"></code></dd>
          <dt>Application</dt>
          <dd id="request-client"></dd>
          <dt>Scopes</dt>
          <dd id="request-scopes"></dd>
        </dl>
        <form id="decision-form" method="post">
          <label for="organization">Organization</label>
          <select id="organization" name="organization" required></select>
          <div class="actions">
            <button type="submit" id="approve-button">Approve</button>
            <button type="button" id="deny-button" class="secondary">Deny</button>
          </div>
        </form>
        <p class="hint">Only approve if you just ran malm login and this code matches your terminal. Approving lets that CLI act for the selected organization.</p>
      </section>

      <section id="done-section" aria-labelledby="done-heading" hidden>
        <h2 id="done-heading" tabindex="-1">Done</h2>
        <p id="done-message"></p>
      </section>`,
  script: `        var codeSection = document.getElementById('code-section');
        var signInSection = document.getElementById('sign-in-section');
        var requestSection = document.getElementById('request-section');
        var doneSection = document.getElementById('done-section');
        var codeForm = document.getElementById('code-form');
        var codeInput = document.getElementById('user-code');
        var signInForm = document.getElementById('sign-in-form');
        var signInButton = document.getElementById('sign-in-button');
        var emailInput = document.getElementById('email');
        var passwordInput = document.getElementById('password');
        var decisionForm = document.getElementById('decision-form');
        var approveButton = document.getElementById('approve-button');
        var denyButton = document.getElementById('deny-button');
        var organizationSelect = document.getElementById('organization');
        var requestCode = document.getElementById('request-code');
        var requestClient = document.getElementById('request-client');
        var requestScopes = document.getElementById('request-scopes');
        var doneHeading = document.getElementById('done-heading');
        var doneMessage = document.getElementById('done-message');
        var state = { userCode: '' };
        var messages = {
          invalidCode: 'That code is not valid. Check the code in your terminal and try again.',
          expired: 'That code has expired. Run malm login again to get a new code.',
          alreadyUsed: 'That code was already used or is no longer valid. Run malm login again.',
          rateLimited: 'Too many attempts. Wait a few minutes, then try again.',
          noOrganization:
            'You are not a member of any organization. Ask your organization admin for an invitation.',
          locked: 'Too many failed sign-in attempts. Wait and try again.',
          signInFailed:
            'That email and password did not match. If you do not have an account, ask your organization admin for an invitation.',
          sessionExpired: 'Your session expired. Sign in again.',
          otherAccount:
            'This code belongs to a different account. Sign in with the account that started the login.',
          generic: 'Something went wrong. Reload the page and try again.'
        };

        function normalizeCode(value) {
          return String(value || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
        }

        function sections() {
          return [codeSection, signInSection, requestSection, doneSection];
        }

        function show(section) {
          sections().forEach(function (item) {
            item.hidden = item !== section;
          });
        }

        function focusFirst(section) {
          var target = section.querySelector('input, select, button');
          if (target) target.focus();
        }

        async function signedIn() {
          var result = await request('/api/auth/get-session');
          return result.status === 200 && Boolean(result.body && result.body.user);
        }

        function finish(message) {
          doneMessage.textContent = message;
          setStatus('', '');
          show(doneSection);
          doneHeading.focus();
        }

        async function review() {
          setStatus('Checking the code…', '');
          var result = await request(
            '/api/auth/device?user_code=' + encodeURIComponent(state.userCode)
          );
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          if (!result.ok || !result.body) {
            var error = result.body && result.body.error;
            setStatus(error === 'expired_token' ? messages.expired : messages.invalidCode, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          if (result.body.status === 'approved') {
            finish('This login was already approved. Return to your terminal.');
            return;
          }
          if (result.body.status === 'denied') {
            finish('This login was already denied. Run malm login again if you still need access.');
            return;
          }
          // The server omits the client when another account claimed the code.
          if (!result.body.client_id) {
            setStatus(messages.otherAccount, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          await loadOrganizations(result.body);
        }

        async function loadOrganizations(device) {
          var result = await request('/api/auth/organization/list');
          if (result.status === 401) {
            show(signInSection);
            setStatus(messages.sessionExpired, 'error');
            focusFirst(signInSection);
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          if (!result.ok || !Array.isArray(result.body)) {
            setStatus(messages.generic, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          organizationSelect.replaceChildren();
          result.body.forEach(function (organization) {
            var option = document.createElement('option');
            option.value = organization.id;
            option.textContent = organization.name;
            organizationSelect.appendChild(option);
          });
          var canApprove = result.body.length > 0;
          organizationSelect.disabled = !canApprove;
          approveButton.disabled = !canApprove;
          requestCode.textContent = state.userCode;
          requestClient.textContent = device.client_id;
          requestScopes.textContent = device.scope ? device.scope : 'No additional scopes';
          show(requestSection);
          if (canApprove) {
            setStatus('', '');
            organizationSelect.focus();
          } else {
            setStatus(messages.noOrganization, 'error');
            denyButton.focus();
          }
        }

        function decisionError(result) {
          if (result.status === 401) {
            show(signInSection);
            setStatus(messages.sessionExpired, 'error');
            focusFirst(signInSection);
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            return;
          }
          var error = result.body && result.body.error;
          if (error === 'expired_token') {
            setStatus(messages.expired, 'error');
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          if (error === 'ORG_NOT_SELECTED' || error === 'ORG_MEMBERSHIP_REQUIRED') {
            setStatus(messages.noOrganization, 'error');
            return;
          }
          if (error === 'access_denied') {
            setStatus(messages.otherAccount, 'error');
            return;
          }
          if (error === 'invalid_request') {
            setStatus(messages.alreadyUsed, 'error');
            return;
          }
          if (bodyCode(result) === 'INVALID_ORIGIN') {
            setStatus('Your browser blocked the request. Reload the page and try again.', 'error');
            return;
          }
          setStatus(messages.generic, 'error');
        }

        async function begin() {
          if (!state.userCode) {
            show(codeSection);
            focusFirst(codeSection);
            return;
          }
          if (!(await signedIn())) {
            show(signInSection);
            focusFirst(signInSection);
            return;
          }
          await review();
        }

        codeForm.addEventListener('submit', function (event) {
          event.preventDefault();
          var value = normalizeCode(codeInput.value);
          if (!value) {
            setStatus('Enter the code from your terminal.', 'error');
            codeInput.focus();
            return;
          }
          state.userCode = value;
          codeInput.value = value;
          begin();
        });

        signInForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          signInButton.disabled = true;
          setStatus('Signing in…', '');
          var result = await post('/api/auth/sign-in/email', {
            email: emailInput.value.trim(),
            password: passwordInput.value
          });
          signInButton.disabled = false;
          passwordInput.value = '';
          if (result.ok) {
            await review();
            return;
          }
          if (result.status === 423) {
            setStatus(bodyMessage(result) || messages.locked, 'error');
            return;
          }
          if (result.status === 429) {
            setStatus(messages.rateLimited, 'error');
            return;
          }
          if (result.status === 401) {
            setStatus(messages.signInFailed, 'error');
            return;
          }
          setStatus(messages.generic, 'error');
        });

        decisionForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (!organizationSelect.value) {
            setStatus(messages.noOrganization, 'error');
            return;
          }
          approveButton.disabled = true;
          setStatus('Approving…', '');
          var result = await post('/api/auth/cli/device/approve', {
            userCode: state.userCode,
            organizationId: organizationSelect.value
          });
          approveButton.disabled = false;
          if (result.ok) {
            finish('Approved. Return to your terminal.');
            return;
          }
          decisionError(result);
        });

        denyButton.addEventListener('click', async function () {
          denyButton.disabled = true;
          setStatus('Denying…', '');
          var result = await post('/api/auth/cli/device/deny', { userCode: state.userCode });
          denyButton.disabled = false;
          if (result.ok) {
            finish('Denied. The CLI did not receive access.');
            return;
          }
          decisionError(result);
        });

        var query = new URLSearchParams(window.location.search);
        state.userCode = normalizeCode(query.get('user_code'));
        codeInput.value = state.userCode;
        begin();`,
};

/** Sends the page with its per-response nonce and headers. */
export const sendDevicePage = (reply: FastifyReply) => sendPage(reply, devicePage);
