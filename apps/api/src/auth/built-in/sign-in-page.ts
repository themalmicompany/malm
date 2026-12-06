import type { FastifyReply } from 'fastify';
import { sendPage, type HtmlPage } from './page-shell.ts';

/**
 * The post-sign-in return target, as page code. It is exported so its behavior
 * is tested directly, and it is also embedded in the page script below.
 */
export const browserRedirectTargetScript = `function redirectTarget(raw, allowedOrigins) {
          if (!raw) return '/members';
          var target;
          try {
            target = new URL(raw);
          } catch (error) {
            return '/members';
          }
          for (var index = 0; index < allowedOrigins.length; index += 1) {
            if (target.origin === allowedOrigins[index]) return target.href;
          }
          return '/members';
        }`;

/**
 * Email and password sign-in for a member an operator invited. There is no
 * sign-up form: an account is created from an invitation, where the invited
 * email binds it.
 */
const signInPage: HtmlPage = {
  title: 'Sign in to Malm',
  body: `      <h1>Sign in to Malm</h1>
      <p class="lede">Sign in with the email address and password for your Malm account.</p>
      <div id="status" class="status" role="status" aria-live="polite"></div>
      <noscript>
        <p class="status error">This page needs JavaScript. Enable it and reload.</p>
      </noscript>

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
        <p class="hint">Have an invitation? Open its link to create your account.</p>
      </section>

      <section id="signed-in-section" aria-labelledby="signed-in-heading" hidden>
        <h2 id="signed-in-heading" tabindex="-1">Signed in</h2>
        <dl>
          <dt>Name</dt>
          <dd id="identity-name"></dd>
          <dt>Email</dt>
          <dd id="identity-email"></dd>
        </dl>
        <p><a href="/members">Go to your organization members</a></p>
        <button type="button" id="sign-out-button" class="secondary">Sign out</button>
      </section>`,
  script: `        var pageDataElement = document.getElementById('page-data');
        var pageData = {};
        if (pageDataElement) {
          try {
            pageData = JSON.parse(pageDataElement.textContent);
          } catch (error) {
            pageData = {};
          }
        }
        var allowedOrigins = Array.isArray(pageData.allowedOrigins) ? pageData.allowedOrigins : [];

        var signInSection = document.getElementById('sign-in-section');
        var signedInSection = document.getElementById('signed-in-section');
        var signInForm = document.getElementById('sign-in-form');
        var signInButton = document.getElementById('sign-in-button');
        var emailInput = document.getElementById('email');
        var passwordInput = document.getElementById('password');
        var identityName = document.getElementById('identity-name');
        var identityEmail = document.getElementById('identity-email');
        var signOutButton = document.getElementById('sign-out-button');
        var signedInHeading = document.getElementById('signed-in-heading');

        function show(section) {
          signInSection.hidden = section !== signInSection;
          signedInSection.hidden = section !== signedInSection;
          if (section === signedInSection) signedInHeading.focus();
          if (section === signInSection) emailInput.focus();
        }

        function showIdentity(user) {
          identityName.textContent = user.name || 'Not set';
          identityEmail.textContent = user.email;
          setStatus('', '');
          show(signedInSection);
        }

        ${browserRedirectTargetScript}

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
          if (result.ok && result.body && result.body.user) {
            window.location.assign(
              redirectTarget(new URLSearchParams(window.location.search).get('redirect_url'), allowedOrigins)
            );
            return;
          }
          if (result.status === 423) {
            setStatus(bodyMessage(result) || 'Too many failed sign-in attempts. Wait and try again.', 'error');
            return;
          }
          if (result.status === 429) {
            setStatus('Too many attempts. Wait a few minutes, then try again.', 'error');
            return;
          }
          if (result.status === 401) {
            setStatus(
              'That email and password did not match. If you do not have an account, ask your organization admin for an invitation.',
              'error'
            );
            return;
          }
          setStatus(bodyMessage(result) || 'Something went wrong. Reload the page and try again.', 'error');
        });

        signOutButton.addEventListener('click', async function () {
          signOutButton.disabled = true;
          setStatus('Signing out…', '');
          var result = await post('/api/auth/sign-out', {});
          signOutButton.disabled = false;
          if (result.ok) {
            passwordInput.value = '';
            setStatus('Signed out.', 'ok');
            show(signInSection);
            return;
          }
          setStatus('Something went wrong. Reload the page and try again.', 'error');
        });

        async function begin() {
          setStatus('Checking your session…', '');
          var result = await request('/api/auth/get-session');
          if (result.status === 200 && result.body && result.body.user) {
            showIdentity(result.body.user);
            return;
          }
          setStatus('', '');
          show(signInSection);
        }

        begin();`,
};

/** Sends the page with its per-response nonce, headers and trusted return origins. */
export const sendSignInPage = (reply: FastifyReply, allowedOrigins: readonly string[]) =>
  sendPage(reply, { ...signInPage, data: { allowedOrigins: [...allowedOrigins] } });
