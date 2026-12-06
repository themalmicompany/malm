// Project-specific ESLint rule.
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      schema: 'Define Zod schemas in a .schema.ts file, then import the schema where it is used.',
    },
  },
  create(context) {
    const zodNamespaces = new Set();
    const isZodCall = (node) =>
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.object.type === 'Identifier' &&
      zodNamespaces.has(node.callee.object.name) &&
      node.callee.property.type === 'Identifier' &&
      !['fromJSONSchema', 'toJSONSchema'].includes(node.callee.property.name);
    const hasZodCallAncestor = (node) => {
      let parent = node.parent;
      while (parent) {
        if (isZodCall(parent)) {
          return true;
        }
        parent = parent.parent;
      }
      return false;
    };

    return {
      ImportDeclaration(node) {
        if (node.source.value !== 'zod') {
          return;
        }
        for (const specifier of node.specifiers) {
          if (
            (specifier.type === 'ImportNamespaceSpecifier' ||
              (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'z')) &&
            specifier.local.name
          ) {
            zodNamespaces.add(specifier.local.name);
          }
        }
      },
      CallExpression(node) {
        if (isZodCall(node) && !hasZodCallAncestor(node)) {
          context.report({ node, messageId: 'schema' });
        }
      },
    };
  },
};
