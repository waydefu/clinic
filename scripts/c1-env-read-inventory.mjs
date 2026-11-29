import ts from 'typescript';

/** Extract literal environment reads without inspecting runtime values. */
export function envNamesRead(source) {
  const file = ts.createSourceFile(
    'env-inventory.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  if (file.parseDiagnostics.length > 0)
    throw new Error('Cannot parse an environment inventory source file.');

  const names = new Set();
  function unwrap(node) {
    while (
      node &&
      (ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isNonNullExpression(node))
    )
      node = node.expression;
    return node;
  }

  function isEnvironment(expression) {
    const node = unwrap(expression);
    return (
      node &&
      ((ts.isIdentifier(node) && ['env', 'environment'].includes(node.text)) ||
        (ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'process' &&
          node.name.text === 'env'))
    );
  }
  const isLiteral = (node) =>
    node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

  function isProcessEnvType(type) {
    return (
      type &&
      ts.isTypeReferenceNode(type) &&
      ts.isQualifiedName(type.typeName) &&
      ts.isIdentifier(type.typeName.left) &&
      type.typeName.left.text === 'NodeJS' &&
      type.typeName.right.text === 'ProcessEnv'
    );
  }

  function addBindingName(key) {
    const computed = ts.isComputedPropertyName(key);
    const literal = computed ? unwrap(key.expression) : key;
    if (!isLiteral(literal) && (computed || !ts.isIdentifier(literal)))
      throw new Error('Cannot inventory a computed environment binding.');
    names.add(literal.text);
  }

  function visit(node) {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      ts.isObjectBindingPattern(node.name) &&
      (isEnvironment(node.initializer) || isProcessEnvType(node.type))
    ) {
      for (const element of node.name.elements) {
        if (element.dotDotDotToken)
          throw new Error('Cannot inventory an environment rest binding.');
        addBindingName(element.propertyName ?? element.name);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(node.left) &&
      isEnvironment(node.right)
    ) {
      for (const property of node.left.properties) {
        if (ts.isSpreadAssignment(property))
          throw new Error('Cannot inventory an environment rest binding.');
        addBindingName(property.name);
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      isEnvironment(node.expression)
    ) {
      names.add(node.name.text);
    } else if (
      ts.isElementAccessExpression(node) &&
      isEnvironment(node.expression) &&
      isLiteral(node.argumentExpression)
    ) {
      names.add(node.argumentExpression.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'required' &&
      isLiteral(node.arguments[0]) &&
      /^[A-Z][A-Z0-9_]+$/.test(node.arguments[0].text)
    ) {
      names.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return names;
}
