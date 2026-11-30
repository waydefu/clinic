import ts from 'typescript';

/**
 * Extract syntactically bounded environment names without reading any values.
 * This is a single-file inventory, not whole-program data-flow analysis:
 * direct env/environment conventions, process.env, const aliases and explicit
 * ProcessEnv parameters, local literal/conditional keys, and a local literal
 * readonly array's every callback. The existing required('NAME') convention
 * is also inventoried. Mutable/indirect aliases, arbitrary computed keys,
 * member aliases, runtime mutation through casts and calls across files
 * require separate source review.
 */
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

  // Bind lexical symbols within this file only, so a shadowed name is not
  // confused with an outer const alias. Never load imports or environment data.
  const checker = ts
    .createProgram(
      [file.fileName],
      { noLib: true, noResolve: true },
      {
        getSourceFile: (name) => (name === file.fileName ? file : undefined),
        getDefaultLibFileName: () => 'lib.d.ts',
        writeFile: () => {},
        getCurrentDirectory: () => '',
        getCanonicalFileName: (name) => name,
        getNewLine: () => '\n',
        useCaseSensitiveFileNames: () => true,
        fileExists: (name) => name === file.fileName,
        readFile: (name) => (name === file.fileName ? source : undefined)
      }
    )
    .getTypeChecker();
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

  function localDeclaration(node) {
    const declarations = checker.getSymbolAtLocation(node)?.declarations;
    return declarations?.length === 1 ? declarations[0] : undefined;
  }

  function constInitializer(node) {
    const declaration = localDeclaration(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      return declaration.initializer;
    }
  }

  function isEnvironment(expression, seen = new Set()) {
    const node = unwrap(expression);
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === 'env') ||
      (ts.isElementAccessExpression(node) &&
        isLiteral(unwrap(node.argumentExpression)) &&
        unwrap(node.argumentExpression).text === 'env')
    ) {
      const receiver = unwrap(node.expression);
      return ts.isIdentifier(receiver) && receiver.text === 'process';
    }
    if (!ts.isIdentifier(node)) return false;
    // Preserve the original env/environment naming convention.
    if (['env', 'environment'].includes(node.text)) return true;
    const declaration = localDeclaration(node);
    if (declaration && ts.isParameter(declaration)) {
      return (
        isProcessEnvType(declaration.type) ||
        isEnvironment(declaration.initializer, seen)
      );
    }
    return isEnvironment(constInitializer(node), seen);
  }

  function everyCallbackNames(parameter) {
    const callback = parameter.parent;
    const call = callback.parent;
    if (
      (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
      callback.parameters[0] !== parameter ||
      !ts.isCallExpression(call) ||
      call.arguments[0] !== callback ||
      !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.name.text !== 'every'
    )
      return null;
    let array = unwrap(call.expression.expression);
    if (ts.isIdentifier(array)) {
      const initializer = constInitializer(array);
      // A const *binding* alone does not make its array contents readonly.
      if (
        !initializer ||
        !ts.isAsExpression(initializer) ||
        !ts.isTypeReferenceNode(initializer.type) ||
        !ts.isIdentifier(initializer.type.typeName) ||
        initializer.type.typeName.text !== 'const'
      )
        return null;
      array = unwrap(initializer);
    }
    return ts.isArrayLiteralExpression(array) &&
      array.elements.every((element) => isLiteral(unwrap(element)))
      ? array.elements.map((element) => unwrap(element).text)
      : null;
  }

  function finiteNames(expression, seen = new Set()) {
    const node = unwrap(expression);
    if (!node || seen.has(node)) return null;
    const next = new Set(seen).add(node);
    if (isLiteral(node)) return [node.text];
    if (ts.isConditionalExpression(node)) {
      const yes = finiteNames(node.whenTrue, next);
      const no = finiteNames(node.whenFalse, next);
      return yes && no ? [...yes, ...no] : null;
    }
    if (!ts.isIdentifier(node)) return null;
    const declaration = localDeclaration(node);
    if (declaration && ts.isParameter(declaration))
      return everyCallbackNames(declaration);
    return finiteNames(constInitializer(node), next);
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
      isEnvironment(node.expression)
    ) {
      for (const name of finiteNames(node.argumentExpression) ?? [])
        names.add(name);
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
