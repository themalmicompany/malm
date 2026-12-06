import { parse } from 'parse5';
import type { z } from 'zod';

import { parsedNodeSchema } from './html.schema.ts';
import type { declaredLinkSchema } from './html.schema.ts';

export type DeclaredLink = z.infer<typeof declaredLinkSchema>;

type ParsedNode = z.infer<typeof parsedNodeSchema>;

function parsedNode(value: ParsedNode): ParsedNode {
  const attrs = value.attrs?.map((attribute) => ({ name: attribute.name, value: attribute.value }));
  const childNodes = value.childNodes?.map(parsedNode);
  const tagName = value.tagName;
  const textValue = value.value;
  return {
    nodeName: value.nodeName,
    ...(tagName ? { tagName } : {}),
    ...(textValue ? { value: textValue } : {}),
    ...(attrs ? { attrs } : {}),
    ...(childNodes ? { childNodes } : {}),
  };
}

function attributes(node: ParsedNode): Record<string, string> {
  return Object.fromEntries(
    (node.attrs ?? []).map((attribute) => [attribute.name.toLowerCase(), attribute.value]),
  );
}

function elements(root: ParsedNode, tagName: string): ParsedNode[] {
  const found: ParsedNode[] = [];
  const visit = (node: ParsedNode): void => {
    if (node.tagName === tagName) {
      found.push(node);
    }
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return found;
}

function text(node: ParsedNode): string {
  return [node.value ?? '', ...(node.childNodes ?? []).map(text)].join('');
}

export function htmlDetails(html: string): {
  title?: string;
  description?: string;
  links: DeclaredLink[];
} {
  const document = parsedNode(parsedNodeSchema.parse(parse(html)));
  const title = elements(document, 'title')
    .map(text)
    .find((value) => value.trim().length > 0)
    ?.trim();
  const description = elements(document, 'meta')
    .map(attributes)
    .find((attribute) => attribute['name']?.toLowerCase() === 'description')
    ?.['content']?.trim();
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    links: elements(document, 'link').flatMap((node) => {
      const attribute = attributes(node);
      const relation = attribute['rel'];
      const url = attribute['href'];
      if (!relation || !url) {
        return [];
      }
      const type = attribute['type']?.toLowerCase();
      return [{ relation: relation.toLowerCase(), url, ...(type ? { type } : {}) }];
    }),
  };
}

export function headerLinks(value: string | undefined): DeclaredLink[] {
  if (!value) {
    return [];
  }
  return value.split(',').flatMap((part) => {
    const start = part.indexOf('<');
    const end = part.indexOf('>');
    if (start === -1 || end <= start) {
      return [];
    }
    const parameters = Object.fromEntries(
      part
        .slice(end + 1)
        .split(';')
        .flatMap((parameter) => {
          const [name, ...rest] = parameter.trim().split('=');
          const parameterValue = rest.join('=').replaceAll('"', '');
          return name && parameterValue ? [[name.toLowerCase(), parameterValue]] : [];
        }),
    );
    const relation = parameters['rel'];
    if (!relation) {
      return [];
    }
    const type = parameters['type'];
    return [
      {
        relation: relation.toLowerCase(),
        url: part.slice(start + 1, end),
        ...(type ? { type } : {}),
      },
    ];
  });
}
