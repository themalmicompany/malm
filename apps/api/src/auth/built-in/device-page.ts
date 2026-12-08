import type { FastifyReply } from 'fastify';
import { deviceScript } from './device-page-script.ts';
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
        <p class="hint">Use your account's email and password. On a new local server, the admin sets the password through the one-time link malm server up printed.</p>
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
  script: deviceScript,
};

/** Sends the page with its per-response nonce and headers. */
export const sendDevicePage = (reply: FastifyReply) => sendPage(reply, devicePage);
