import { expect, test } from 'vitest';
import { renderMarkdown } from './render-markdown.ts';

test('renders paragraphs, lists, links and code without interpreting raw HTML', () => {
  expect(
    renderMarkdown(
      'Hello **world**.\n\n- `one`\n- [docs](https://example.com)\n\n```sh\necho ok\n```\n\n<script>alert(1)</script>',
    ),
  ).toStrictEqual(
    '<p>Hello <strong>world</strong>.</p>\n<ul>\n<li><code>one</code></li>\n<li><a href="https://example.com">docs</a></li>\n</ul>\n<pre><code class="language-sh">echo ok\n</code></pre>\n<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n',
  );
});

test('does not activate unsafe links or fetch images from recorded Markdown', () => {
  const output = renderMarkdown(
    '[bad](javascript:alert(1))\n\n![tracking](https://example.com/pixel.png)',
  );
  expect(output).not.toMatch(/<a|<img/u);
  expect(output).toMatch(/tracking/u);
});
