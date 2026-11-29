import * as ts from 'typescript';

const MAX_FACTS = 8;

// The first function found in a fragment of code, with what is needed to report line numbers.
interface ParsedFunction {
  node: ts.FunctionLikeDeclaration;
  source: ts.SourceFile;
  addedLines: number; // lines added in front of the fragment to make it parse
}

// A card holds a fragment, so a method or object property only parses inside a wrapper.
const WRAPPERS: [string, string][] = [
  ['', ''],
  ['class __Wrapper {\n', '\n}'],
  ['const __wrapper = {\n', '\n};'],
];

function parseFunction(text: string): ParsedFunction | undefined {
  for (const [before, after] of WRAPPERS) {
    // TSX also accepts JSX in fragments taken from .jsx and .tsx files.
    for (const fileName of ['fragment.ts', 'fragment.tsx']) {
      const source = ts.createSourceFile(fileName, before + text + after, ts.ScriptTarget.Latest, true);
      // The parser recovers from errors instead of throwing. parseDiagnostics is not in the public types.
      const errors = (source as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics;
      if (errors.length > 0) {
        continue;
      }
      const node = firstFunction(source);
      if (node) {
        return { node, source, addedLines: before ? 1 : 0 };
      }
    }
  }
  return undefined;
}

function isFunctionNode(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

function firstFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  return isFunctionNode(node) ? node : ts.forEachChild(node, firstFunction);
}

// The nodes of the function's own body, leaving out nested functions.
function ownNodes<T extends ts.Node>(fn: ParsedFunction, matches: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (isFunctionNode(node)) {
      return;
    }
    if (matches(node)) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  if (fn.node.body) {
    visit(fn.node.body);
  }
  return found;
}

// Code without comments or formatting differences, for comparison.
function normalized(fn: ParsedFunction, node: ts.Node): string {
  return ts.createPrinter({ removeComments: true })
    .printNode(ts.EmitHint.Unspecified, node, fn.source)
    .replace(/\s+/g, ' ')
    .trim();
}

// The items of "current" that have no counterpart with the same key in "previous".
function unmatched<T>(previous: string[], current: T[], key: (item: T) => string): T[] {
  const remaining = [...previous];
  return current.filter((item) => {
    const index = remaining.indexOf(key(item));
    if (index < 0) {
      return true;
    }
    remaining.splice(index, 1);
    return false;
  });
}

function functionName({ node }: ParsedFunction): string | undefined {
  if (node.name) {
    return node.name.getText();
  }
  const parent = node.parent;
  const named = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent);
  return named ? parent.name.getText() : undefined;
}

function parameters(fn: ParsedFunction): string {
  return fn.node.parameters.map((parameter) => normalized(fn, parameter)).join(', ');
}

function isAsync({ node }: ParsedFunction): boolean {
  return !!ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
}

// What an empty return gives back, or undefined for a return with a real value.
function emptyReturnValue(statement: ts.ReturnStatement): 'null' | 'undefined' | 'nothing' | undefined {
  const value = statement.expression;
  if (!value) {
    return 'nothing';
  }
  if (value.kind === ts.SyntaxKind.NullKeyword) {
    return 'null';
  }
  return ts.isIdentifier(value) && value.text === 'undefined' ? 'undefined' : undefined;
}

// Identifies a return by its value and the condition that leads to it.
function returnKey(fn: ParsedFunction, statement: ts.ReturnStatement): string {
  let parent: ts.Node = statement.parent;
  while (parent !== fn.node && !ts.isIfStatement(parent)) {
    parent = parent.parent;
  }
  const condition = ts.isIfStatement(parent) ? normalized(fn, parent.expression) : '';
  return `${emptyReturnValue(statement)} ${condition}`;
}

function emptyReturns(fn: ParsedFunction): ts.ReturnStatement[] {
  return ownNodes(fn, ts.isReturnStatement).filter((statement) => emptyReturnValue(statement) !== undefined);
}

function lineOf(fn: ParsedFunction, position: number, newStartLine: number): number {
  return newStartLine + fn.source.getLineAndCharacterOfPosition(position).line - fn.addedLines;
}

// Whether any code in the function can still run after the statement.
function hasCodeAfter(fn: ParsedFunction, statement: ts.Node): boolean {
  for (let node = statement; node !== fn.node && node !== fn.node.body; node = node.parent) {
    const parent = node.parent;
    if (ts.isIterationStatement(parent, false)) {
      return true;
    }
    if (ts.isBlock(parent) && parent.statements.indexOf(node as ts.Statement) < parent.statements.length - 1) {
      return true;
    }
  }
  return false;
}

function swallowedErrors(previous: ParsedFunction, current: ParsedFunction, newStartLine: number): string[] {
  const oldClauses = ownNodes(previous, ts.isCatchClause).map((clause) => normalized(previous, clause));
  return unmatched(oldClauses, ownNodes(current, ts.isCatchClause), (clause) => normalized(current, clause))
    .filter((clause) => {
      let leaves = false;
      const visit = (node: ts.Node) => {
        if (ts.isThrowStatement(node) || ts.isReturnStatement(node)) {
          leaves = true;
        } else if (!isFunctionNode(node)) {
          ts.forEachChild(node, visit);
        }
      };
      visit(clause.block);
      return !leaves;
    })
    .map((clause) => {
      const start = lineOf(current, clause.getStart(), newStartLine);
      const end = lineOf(current, clause.getEnd(), newStartLine);
      // "returns undefined" is only true when nothing runs after the try statement.
      const result = hasCodeAfter(current, clause.parent) ? '' : '; the function then returns undefined';
      return `catch block at lines ${start}-${end} swallows the error${result}`;
    });
}

// Property names of the object literals the function returns.
function returnedFields(fn: ParsedFunction): { objects: number; spread: boolean; names: Set<string> } {
  const values: (ts.Node | undefined)[] = ownNodes(fn, ts.isReturnStatement).map((statement) => statement.expression);
  if (ts.isArrowFunction(fn.node) && !ts.isBlock(fn.node.body)) {
    values.push(fn.node.body);
  }
  const result = { objects: 0, spread: false, names: new Set<string>() };
  for (let value of values) {
    while (value && ts.isParenthesizedExpression(value)) {
      value = value.expression;
    }
    if (!value || !ts.isObjectLiteralExpression(value)) {
      continue;
    }
    result.objects++;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        result.spread = true;
      } else if (!ts.isComputedPropertyName(property.name)) {
        result.names.add(property.name.getText());
      }
    }
  }
  return result;
}

function fieldFacts(previous: ParsedFunction, current: ParsedFunction): string[] {
  const before = returnedFields(previous);
  const after = returnedFields(current);
  // With a spread, or without an object on both sides, the fields cannot be compared reliably.
  if (!before.objects || !after.objects || before.spread || after.spread) {
    return [];
  }
  const gained = [...after.names].filter((name) => !before.names.has(name));
  const lost = [...before.names].filter((name) => !after.names.has(name));
  return [
    ...(gained.length ? [`Returned object gained field(s): ${gained.join(', ')}`] : []),
    ...(lost.length ? [`Returned object lost field(s): ${lost.join(', ')}`] : []),
  ];
}

function compare(previous: ParsedFunction, current: ParsedFunction, newText: string, newStartLine: number): string[] {
  const facts: string[] = [];

  const oldName = functionName(previous);
  const newName = functionName(current);
  if (oldName && newName && oldName !== newName) {
    facts.push(`Renamed or replaced: ${oldName} -> ${newName}`);
  }

  if (parameters(previous) !== parameters(current)) {
    facts.push(`Parameters changed: (${parameters(previous)}) -> (${parameters(current)})`);
  }

  if (isAsync(previous) !== isAsync(current)) {
    facts.push(isAsync(current) ? 'Now async' : 'No longer async');
  }

  const oldReturns = emptyReturns(previous).map((statement) => returnKey(previous, statement));
  for (const statement of unmatched(oldReturns, emptyReturns(current), (item) => returnKey(current, item))) {
    const value = emptyReturnValue(statement) === 'null' ? 'null' : 'undefined';
    facts.push(`New return path: returns ${value} at line ${lineOf(current, statement.getStart(), newStartLine)}`);
  }

  facts.push(...swallowedErrors(previous, current, newStartLine));
  facts.push(...fieldFacts(previous, current));

  const oldThrows = ownNodes(previous, ts.isThrowStatement).map((statement) => normalized(previous, statement));
  const lines = newText.split('\n');
  for (const statement of unmatched(oldThrows, ownNodes(current, ts.isThrowStatement), (item) => normalized(current, item))) {
    const line = lineOf(current, statement.getStart(), newStartLine);
    facts.push(`New throw at line ${line}: ${lines[line - newStartLine].trim()}`);
  }

  return facts.slice(0, MAX_FACTS);
}

// Facts about how a function changed, derived from its old and new source text.
export function computeChangeFacts(oldText: string, newText: string, newStartLine: number): string[] {
  if (oldText.trim() === '') {
    return ['New function'];
  }
  try {
    const previous = parseFunction(oldText);
    const current = parseFunction(newText);
    return previous && current ? compare(previous, current, newText, newStartLine) : [];
  } catch {
    return [];
  }
}
