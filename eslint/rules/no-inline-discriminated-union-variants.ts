// Project-specific ESLint rule.
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      variant:
        'Define each discriminated-union variant as a named schema, then compose those schemas here.',
    },
  },
  create(context) {
    const zodNamespaces = new Set();
    const isDiscriminatedUnion = (node) =>
      node.callee.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.object.type === 'Identifier' &&
      zodNamespaces.has(node.callee.object.name) &&
      node.callee.property.type === 'Identifier' &&
      node.callee.property.name === 'discriminatedUnion';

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
        const variants = node.arguments[1];
        if (
          isDiscriminatedUnion(node) &&
          variants?.type === 'ArrayExpression' &&
          variants.elements.some((variant) => variant?.type !== 'Identifier')
        ) {
          context.report({ node, messageId: 'variant' });
        }
      },
    };
  },
};
