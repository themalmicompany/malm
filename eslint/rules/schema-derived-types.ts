// Project-specific ESLint rule.
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      interface: 'Do not define interfaces. Export a Zod schema and infer its type with z.infer.',
      type: 'Do not define standalone type aliases. Export a Zod schema and infer its type with z.infer.',
    },
  },
  create(context) {
    const isZodInfer = (type) =>
      type.type === 'TSTypeReference' &&
      type.typeName.type === 'TSQualifiedName' &&
      type.typeName.left.type === 'Identifier' &&
      type.typeName.left.name === 'z' &&
      type.typeName.right.name === 'infer';

    return {
      TSInterfaceDeclaration(node) {
        context.report({ node, messageId: 'interface' });
      },
      TSTypeAliasDeclaration(node) {
        if (!isZodInfer(node.typeAnnotation)) {
          context.report({ node, messageId: 'type' });
        }
      },
    };
  },
};
