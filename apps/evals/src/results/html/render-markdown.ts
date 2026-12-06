import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ html: false });
markdown.renderer.rules['image'] = (tokens, index) =>
  markdown.utils.escapeHtml(tokens[index]?.content ?? '');

export const renderMarkdown = (value: string): string => markdown.render(value);
