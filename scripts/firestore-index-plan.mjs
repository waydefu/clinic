import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { isDirectRun } from './direct-run.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const QUERY_INDEX_MATRIX_PATH =
  'infra/firestore/query-index-matrix.json';
export const QUERY_SOURCE_DIR = 'apps/api/src/firestore';

function indexKey(index) {
  const fields = (index.fields ?? [])
    .map((field) => `${field.fieldPath}:${field.order ?? field.arrayConfig}`)
    .join(',');
  return `${index.collectionGroup}|${index.queryScope}|${fields}`;
}

// A matrix field is ascending unless it is written "name desc". Which
// directions need an index of their own
// (https://firebase.google.com/docs/firestore/query-data/index-overview, 2026-12-23):
// a sorted or range field needs an index in the direction it is sorted, an
// equality field accepts either, and an index ends with the document name in the
// direction of its last field.
function parseMatrixField(field) {
  const [, name, suffix] = /^(\S+)( desc)?$/.exec(field) ?? [];
  return name === undefined
    ? undefined
    : { name, direction: suffix === undefined ? 'asc' : 'desc' };
}

const formatField = ({ name, direction }) =>
  direction === 'desc' ? `${name} desc` : name;

export function loadQueryIndexMatrix(readFile = readFileSync) {
  return JSON.parse(readFile(join(root, QUERY_INDEX_MATRIX_PATH), 'utf8'));
}

export function loadFirestoreIndexes(readFile = readFileSync) {
  return JSON.parse(readFile(join(root, 'firestore.indexes.json'), 'utf8'));
}

export function loadQuerySources(
  readFile = readFileSync,
  readDir = readdirSync
) {
  // Recursive: a repository split into a subfolder must stay covered.
  const paths = readDir(join(root, QUERY_SOURCE_DIR), { recursive: true });
  return [
    ...paths
      .map((name) => name.replaceAll('\\', '/'))
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .sort()
      .map((name) => `${QUERY_SOURCE_DIR}/${name}`),
    'apps/api/src/auth/step-up/staff-step-up.service.ts',
    // Not a query file: it holds the collection names the service uses.
    'apps/api/src/auth/step-up/step-up-records.ts',
    'apps/worker/src/calendar-invariants.ts',
    'apps/worker/src/calendar-sync/calendar-pilot-activation.ts',
    'apps/worker/src/calendar-sync/firestore-calendar-sync.repository.ts',
    // Not a query file either: the worker's collection names.
    'apps/worker/src/collections.ts'
  ].map((path) => ({ path, text: readFile(join(root, path), 'utf8') }));
}

// Code -> matrix direction (B-44): a static, deterministic AST scan of each
// `collection(x).where(..).orderBy(..)` chain. Known limits (shortcut: widen
// when a real query needs it): only the sources passed in are scanned, by
// default apps/api/src/firestore/**/*.ts, the step-up service and three Calendar
// workers; other worker and patient-directory queries stay matrix-only; a query built across
// statements or helper functions is not
// seen unless the chain itself carries two or more fields, and then it fails
// closed; a collection name resolves from a literal, a top-level literal const
// bound by scope and never assigned, or an object constant in the same or
// another scanned file.
const EQUALITY_OPERATORS = new Set([
  '==',
  'in',
  'array-contains',
  'array-contains-any'
]);

const ASCENDING = { direction: 'asc' };

const literalText = (node) =>
  node !== undefined &&
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

function unwrap(node) {
  while (
    node !== undefined &&
    (ts.isAsExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

function fieldName(node) {
  return (
    literalText(node) ??
    (node !== undefined && node.getText() === 'FieldPath.documentId()'
      ? '__name__'
      : undefined)
  );
}

function parseSource({ path, text }) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const objects = new Map();
  const imports = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const init = unwrap(node.initializer);
      if (init !== undefined && ts.isObjectLiteralExpression(init)) {
        const entries = new Map();
        for (const property of init.properties) {
          const value = ts.isPropertyAssignment(property)
            ? literalText(unwrap(property.initializer))
            : undefined;
          if (value !== undefined) entries.set(property.name.getText(), value);
        }
        objects.set(node.name.text, entries);
      }
    }
    const bindings =
      ts.isImportDeclaration(node) && node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        imports.set(element.name.text, {
          from: node.moduleSpecifier.text,
          exported: (element.propertyName ?? element.name).text
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { path, file, objects, imports };
}

// A type checker over this one file only (no lib, no module resolution): just
// enough to bind each identifier to the declaration it refers to.
function checkerFor(parsed) {
  if (parsed.checker === undefined) {
    const host = {
      getSourceFile: (name) => (name === parsed.path ? parsed.file : undefined),
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => name === parsed.path,
      readFile: () => undefined
    };
    parsed.checker = ts
      .createProgram({
        rootNames: [parsed.path],
        options: { noLib: true, noResolve: true, types: [] },
        host
      })
      .getTypeChecker();
  }
  return parsed.checker;
}

function isWriteTarget(identifier) {
  const parent = identifier.parent;
  return (
    (ts.isBinaryExpression(parent) &&
      parent.left === identifier &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
    ((ts.isPrefixUnaryExpression(parent) ||
      ts.isPostfixUnaryExpression(parent)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(
        parent.operator
      ))
  );
}

function resolveCollection(node, parsed, byPath) {
  const literal = literalText(node);
  if (literal !== undefined) return literal;
  if (node !== undefined && ts.isIdentifier(node)) {
    const declarations = parsed.file.statements.flatMap((statement) =>
      ts.isVariableStatement(statement) &&
      (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
        ? [...statement.declarationList.declarations].filter(
            (declaration) =>
              ts.isIdentifier(declaration.name) &&
              declaration.name.text === node.text &&
              literalText(unwrap(declaration.initializer)) !== undefined
          )
        : []
    );
    if (declarations.length !== 1) return undefined;
    // Scope-aware: the argument must bind to this top-level const (not to a
    // parameter or a shadowing local of the same name), and nothing may assign
    // to it. Other reads of the constant cannot change its value.
    const checker = checkerFor(parsed);
    const symbol = checker.getSymbolAtLocation(declarations[0].name);
    if (symbol === undefined || checker.getSymbolAtLocation(node) !== symbol)
      return undefined;
    let assigned = false;
    const check = (current) => {
      if (
        ts.isIdentifier(current) &&
        current.text === node.text &&
        isWriteTarget(current) &&
        checker.getSymbolAtLocation(current) === symbol
      ) {
        assigned = true;
      }
      ts.forEachChild(current, check);
    };
    check(parsed.file);
    return assigned
      ? undefined
      : literalText(unwrap(declarations[0].initializer));
  }
  if (
    node === undefined ||
    !ts.isPropertyAccessExpression(node) ||
    !ts.isIdentifier(node.expression)
  ) {
    return undefined;
  }
  const local = parsed.objects.get(node.expression.text);
  if (local !== undefined) return local.get(node.name.text);
  const imported = parsed.imports.get(node.expression.text);
  if (imported === undefined || !imported.from.startsWith('.')) {
    return undefined;
  }
  const target = byPath.get(
    posix.join(
      posix.dirname(parsed.path),
      imported.from.replace(/\.js$/, '.ts')
    )
  );
  return target?.objects.get(imported.exported)?.get(node.name.text);
}

// Root-first list of the `.name(args)` calls that make up one chain.
function chainOf(outer) {
  const calls = [];
  let node = outer;
  while (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression)
  ) {
    calls.unshift({ name: node.expression.name.text, args: node.arguments });
    node = node.expression.expression;
  }
  return calls;
}

export function findUnlistedQueryShapes(sources, matrix) {
  const parsedSources = sources.map(parseSource);
  const byPath = new Map(parsedSources.map((parsed) => [parsed.path, parsed]));
  const listed = (matrix.queries ?? []).map((query) => ({
    collection: query.collection,
    fields: (query.fields ?? []).map(parseMatrixField),
    composite: query.composite === true
  }));
  // The last matching entry wins.
  const findListing = (collection, shape) =>
    listed.findLast(
      (entry) =>
        entry.collection === collection &&
        entry.fields.length === shape.length &&
        shape.every(
          (field, position) =>
            entry.fields[position]?.name === field.name &&
            (field.equality ||
              entry.fields[position].direction === field.direction)
        )
    );
  const issues = [];

  const inspect = (outer, source) => {
    const calls = chainOf(outer);
    const queryCalls = calls.filter(
      (call) => call.name === 'where' || call.name === 'orderBy'
    );
    if (queryCalls.length === 0) return;
    const line =
      source.file.getLineAndCharacterOfPosition(outer.getStart()).line + 1;
    const where = `${source.path}:${line}`;
    const equality = [];
    const range = [];
    const order = [];
    let analysable = true;
    for (const call of queryCalls) {
      const field = fieldName(call.args[0]);
      const operator = literalText(call.args[1]);
      if (
        field === undefined ||
        (call.name === 'where' && operator === undefined)
      ) {
        analysable = false;
      } else if (call.name === 'orderBy') {
        const direction =
          call.args[1] === undefined ? 'asc' : literalText(call.args[1]);
        order.push({
          name: field,
          direction:
            direction === 'asc' || direction === 'desc' ? direction : undefined
        });
      } else {
        (EQUALITY_OPERATORS.has(operator) ? equality : range).push(field);
      }
    }
    // A range filter without its own orderBy sorts like the last explicit
    // order, or ascending when there is none
    // (https://firebase.google.com/docs/firestore/reference/rest/v1/StructuredQuery).
    const directionOf = (name) =>
      (order.find((entry) => entry.name === name) ?? order.at(-1) ?? ASCENDING)
        .direction;
    const fields = [
      ...new Set([...equality, ...range, ...order.map((entry) => entry.name)])
    ].map((name) =>
      equality.includes(name)
        ? { name, direction: 'asc', equality: true }
        : { name, direction: directionOf(name), equality: false }
    );
    // An inequality on one field ordered by that same field and an
    // explicit document-name tiebreaker in the same direction uses the
    // automatic single-field index. Do not waive checks for extra equality
    // fields, a reversed tiebreaker, or unresolved ordering directions.
    const singleFieldNameTail =
      fields.length === 2 &&
      fields[1].name === '__name__' &&
      equality.length === 0 &&
      range.length > 0 &&
      range.every((name) => name === fields[0].name) &&
      order.length === 2 &&
      order[0].name === fields[0].name &&
      order[1].name === '__name__' &&
      order[0].direction !== undefined &&
      order[0].direction === order[1].direction;
    if (analysable && (fields.length < 2 || singleFieldNameTail)) return;
    const lastCollection = calls.findLastIndex(
      (call) => call.name === 'collection' || call.name === 'collectionGroup'
    );
    const collection =
      lastCollection < 0
        ? undefined
        : resolveCollection(calls[lastCollection].args[0], source, byPath);
    if (
      !analysable ||
      collection === undefined ||
      order.some((entry) => entry.direction === undefined)
    ) {
      issues.push(
        `Cannot resolve the collection, field names or sort directions of a multi-field query at ${where}; write it as one collection(...).where/orderBy chain with literal names and directions so the matrix check can see it.`
      );
      return;
    }
    const exact = findListing(collection, fields);
    const tail = fields.at(-1);
    const withoutName =
      exact === undefined && tail.name === '__name__'
        ? findListing(collection, fields.slice(0, -1))
        : undefined;
    const listing =
      withoutName?.fields.at(-1).direction === tail.direction
        ? withoutName
        : exact;
    const label = `${collection}: ${fields.map(formatField).join(', ')} at ${where}`;
    if (listing === undefined) {
      issues.push(
        `Unlisted Firestore query shape ${label}; add it to ${QUERY_INDEX_MATRIX_PATH} (and to firestore.indexes.json when it needs a composite index).`
      );
    } else if (range.length + order.length > 0 && !listing.composite) {
      issues.push(
        `Firestore query shape ${label} needs a composite index but the matrix lists it as composite:false.`
      );
    }
  };

  for (const parsed of parsedSources) {
    const visit = (node) => {
      // Only the outermost call of a chain starts an inspection.
      const insideChain =
        node.parent !== undefined &&
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.expression === node;
      if (ts.isCallExpression(node) && !insideChain) inspect(node, parsed);
      ts.forEachChild(node, visit);
    };
    visit(parsed.file);
  }
  return issues;
}

export function evaluateFirestoreIndexPlan({
  matrix = loadQueryIndexMatrix(),
  indexes = loadFirestoreIndexes(),
  sources = loadQuerySources()
} = {}) {
  const issues = [];
  if (matrix.directClientAccess !== 'deny') {
    issues.push('Index plan must keep Firestore Rules deny-all for browsers.');
  }
  const defined = new Set((indexes.indexes ?? []).map(indexKey));
  const expectedIndexes = new Set();
  for (const query of matrix.queries ?? []) {
    const fields = (query.fields ?? []).map(parseMatrixField);
    const unreadable = fields.indexOf(undefined);
    if (unreadable >= 0) {
      issues.push(
        `Matrix field "${query.fields[unreadable]}" of ${query.id} must be a field name, or a field name followed by " desc".`
      );
      continue;
    }
    if (!query.composite) continue;
    const expected = indexKey({
      collectionGroup: query.collection,
      queryScope: 'COLLECTION',
      fields: fields.map(({ name, direction }) => ({
        fieldPath: name,
        order: direction === 'desc' ? 'DESCENDING' : 'ASCENDING'
      }))
    });
    expectedIndexes.add(expected);
    if (!defined.has(expected)) {
      issues.push(
        `Missing composite index for ${query.id} (${query.collection}: ${query.fields.join(', ')}).`
      );
    }
  }
  for (const index of indexes.indexes ?? []) {
    if (!expectedIndexes.has(indexKey(index))) {
      issues.push(
        `Unlisted composite index ${index.collectionGroup} (${index.queryScope}).`
      );
    }
  }
  issues.push(...findUnlistedQueryShapes(sources, matrix));
  return { ok: issues.length === 0, issues };
}

export function planFirestoreIndexDeploy() {
  const evaluation = evaluateFirestoreIndexPlan();
  return {
    execute: false,
    config: 'firestore.indexes.json',
    rulesRemainDenyAll: true,
    evaluation,
    deployCommand:
      'firebase deploy --only firestore:indexes --project=beauessence-clinic-stg-c1a01',
    rollback:
      'Do not delete an index still used by the previous revision. Index cleanup is a later named packet.',
    note: 'This plan does not deploy. Live indexes stay empty until a post-merge exact-SHA packet.'
  };
}

if (isDirectRun(import.meta.url)) {
  const plan = planFirestoreIndexDeploy();
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  process.exit(plan.evaluation.ok ? 0 : 1);
}
