import { randomBytes } from 'node:crypto';
import type { FastifyReply } from 'fastify';

/** A per-response CSP nonce. 16 bytes is well above the guessing range. */
const pageNonce = () => randomBytes(16).toString('base64');

/**
 * Every built-in page is a public document whose only secrets are in its query
 * string and the session cookie the browser sends back. It loads no external
 * asset, so a nonce'd inline script and style are the whole policy.
 * `frame-ancestors` and `X-Frame-Options` keep it out of frames; `no-referrer`
 * keeps a token or invitation id out of a follow-up request's Referer.
 */
const pageHeaders = (nonce: string): Record<string, string> => ({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
});

/** The shared document style: one card, plain controls and readable lists. */
const pageStyle = `
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        background: #f4f5f7;
        color: #16181d;
        font: 1rem/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif;
      }
      main {
        width: min(40rem, 100%);
        padding: 2rem;
        border: 1px solid #d7dae0;
        border-radius: 0.75rem;
        background: #ffffff;
      }
      h1 { margin: 0 0 0.5rem; font-size: 1.5rem; line-height: 1.25; }
      h2 { margin: 0 0 0.75rem; font-size: 1.125rem; }
      h3 { margin: 1.5rem 0 0.5rem; font-size: 1rem; }
      p { margin: 0 0 1rem; }
      .lede, .hint { color: #4b5160; }
      .hint { font-size: 0.875rem; }
      form { display: grid; gap: 0.5rem; margin: 0 0 1rem; }
      label { font-weight: 600; }
      input, select {
        width: 100%;
        padding: 0.625rem 0.75rem;
        border: 1px solid #8a909c;
        border-radius: 0.375rem;
        background: #ffffff;
        color: inherit;
        font: inherit;
      }
      button {
        padding: 0.625rem 1rem;
        border: 1px solid #1f4fd1;
        border-radius: 0.375rem;
        background: #1f4fd1;
        color: #ffffff;
        font: inherit;
        font-weight: 600;
        cursor: pointer;
      }
      button.secondary {
        border-color: #8a909c;
        background: #ffffff;
        color: #16181d;
      }
      button:disabled { opacity: 0.55; cursor: not-allowed; }
      input:focus-visible, select:focus-visible, button:focus-visible {
        outline: 3px solid #1f4fd1;
        outline-offset: 2px;
      }
      .actions { display: flex; gap: 0.75rem; flex-wrap: wrap; }
      .status { min-height: 1.5rem; margin: 0 0 1rem; font-weight: 600; }
      .status.error { color: #b3261e; }
      .status.ok { color: #1d6b3a; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; margin: 0 0 1rem; }
      dt { font-weight: 600; }
      dd { margin: 0; overflow-wrap: anywhere; }
      code { font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace; }
      table { width: 100%; border-collapse: collapse; margin: 0 0 1rem; }
      caption { text-align: left; font-weight: 600; padding: 0 0 0.5rem; }
      th, td { padding: 0.5rem; border-bottom: 1px solid #e3e6eb; text-align: left; vertical-align: middle; overflow-wrap: anywhere; }
      th { font-size: 0.875rem; color: #4b5160; }
      td button { padding: 0.375rem 0.75rem; }
      ul { margin: 0 0 1rem; padding-left: 1.25rem; }
      li { margin: 0 0 0.25rem; overflow-wrap: anywhere; }
      [hidden] { display: none !important; }
`;

/**
 * The small client helper every page includes before its own logic: one status
 * region, JSON fetch with the same-origin cookie, and POST. It never writes
 * markup.
 */
const pageClientPrelude = `
        var status = document.getElementById('status');

        function setStatus(message, tone) {
          status.textContent = message;
          status.className = 'status' + (tone ? ' ' + tone : '');
        }

        async function request(path, options) {
          try {
            var response = await fetch(path, Object.assign({ credentials: 'same-origin' }, options));
            var body = null;
            try {
              body = await response.json();
            } catch (error) {
              body = null;
            }
            return { status: response.status, ok: response.ok, body: body };
          } catch (error) {
            return { status: 0, ok: false, body: null };
          }
        }

        function post(path, body) {
          return request(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          });
        }

        function bodyCode(result) {
          return result.body && typeof result.body === 'object' ? result.body.code : undefined;
        }

        function bodyMessage(result) {
          return result.body && typeof result.body === 'object' && typeof result.body.message === 'string'
            ? result.body.message
            : undefined;
        }
`;

export type HtmlPage = {
  title: string;
  /** The content of `<main>`; static markup only. */
  body: string;
  /** The body of the page's IIFE, after the shared prelude. */
  script: string;
  /** Server-supplied data the script reads, rendered as an inert JSON block. */
  data?: unknown;
};

/**
 * Server data as an inert JSON block. Escaping `<` keeps a value from closing the
 * element; the script reads it with `JSON.parse(textContent)`, never as code.
 */
const pageDataBlock = (nonce: string, data: unknown) =>
  `    <script nonce="${nonce}" type="application/json" id="page-data">${JSON.stringify(
    data,
  ).replace(/</gu, '\\u003c')}</script>\n`;

/**
 * One self-contained document: no framework, no build step and no external
 * asset. Every value a script displays comes from an API response and is
 * written with `textContent`.
 */
const renderPage = (nonce: string, page: HtmlPage): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${page.title}</title>
    <style nonce="${nonce}">${pageStyle}</style>
  </head>
  <body>
    <main>
${page.body}
    </main>
${page.data === undefined ? '' : pageDataBlock(nonce, page.data)}    <script nonce="${nonce}">
      (function () {
        'use strict';
${pageClientPrelude}
${page.script}
      })();
    </script>
  </body>
</html>
`;

/** Sends a page with its per-response nonce and headers. */
export const sendPage = (reply: FastifyReply, page: HtmlPage) => {
  const nonce = pageNonce();
  return reply.headers(pageHeaders(nonce)).send(renderPage(nonce, page));
};
