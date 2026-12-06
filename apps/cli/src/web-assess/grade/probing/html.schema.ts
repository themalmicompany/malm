import { z } from 'zod';

type HtmlAttribute = {
  name: string;
  value: string;
};

type ParsedNode = {
  nodeName: string;
  tagName?: string;
  value?: string;
  attrs?: HtmlAttribute[];
  childNodes?: ParsedNode[];
};

export const declaredLinkSchema = z.custom<{ relation: string; url: string; type?: string }>();
export const parsedNodeSchema = z.custom<ParsedNode>();
