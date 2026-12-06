import Fastify from 'fastify';
import { expect, test } from 'vitest';
import { sendPage, type HtmlPage } from './page-shell.ts';

/** Render the document `sendPage` writes through a real Fastify reply. */
const render = async (page: HtmlPage) => {
  const app = Fastify();
  app.get('/', (_request, reply) => {
    sendPage(reply, page);
  });
  try {
    const response = await app.inject({ method: 'GET', url: '/' });
    return response.payload;
  } finally {
    await app.close();
  }
};

test('page data cannot close the data script element', async () => {
  const injected = '</script><script>alert(1)</script>';
  const html = await render({ title: 'Fixture', body: '', script: '', data: { injected } });

  expect(html).not.toContain(injected);
  expect(html).toContain('\\u003c/script>');
  expect(html).toContain('\\u003cscript>alert(1)');
});
