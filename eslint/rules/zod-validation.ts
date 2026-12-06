// Project-specific ESLint rule.
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      validation:
        'Validate unknown or RuntimeValue input with an imported Zod schema instead of handwritten runtime checks.',
    },
  },
  create(context) {
    const isRuntimeValue = (type) =>
      type?.type === 'TSUnknownKeyword' ||
      (type?.type === 'TSTypeReference' &&
        type.typeName.type === 'Identifier' &&
        type.typeName.name === 'RuntimeValue');
    const isUntrustedParameter = (node) => {
      if (node.type !== 'Identifier') {
        return false;
      }
      let parent = node.parent;
      while (parent) {
        if (
          (parent.type === 'ArrowFunctionExpression' ||
            parent.type === 'FunctionDeclaration' ||
            parent.type === 'FunctionExpression') &&
          parent.params.some(
            (parameter) =>
              parameter.type === 'Identifier' &&
              parameter.name === node.name &&
              isRuntimeValue(parameter.typeAnnotation?.typeAnnotation),
          )
        ) {
          return true;
        }
        parent = parent.parent;
      }
      return false;
    };
    const reportIfUntrusted = (node) => {
      if (isUntrustedParameter(node)) {
        context.report({ node, messageId: 'validation' });
      }
    };

    return {
      UnaryExpression(node) {
        if (node.operator === 'typeof') {
          reportIfUntrusted(node.argument);
        }
      },
      BinaryExpression(node) {
        if (node.operator === 'in') {
          reportIfUntrusted(node.right);
        }
      },
      CallExpression(node) {
        if (
          node.callee.type === 'MemberExpression' &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'Array' &&
          node.callee.property.type === 'Identifier' &&
          node.callee.property.name === 'isArray'
        ) {
          reportIfUntrusted(node.arguments[0]);
        }
      },
    };
  },
};
