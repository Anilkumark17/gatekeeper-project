import * as path from 'node:path';
import * as vscode from 'vscode';
import { ChangedFunction, DiffHunk } from './types';

type AnySymbol = vscode.DocumentSymbol | vscode.SymbolInformation;

// A kept symbol, reduced to what the mapping needs.
interface FunctionSymbol {
  name: string;
  startLine: number; // 1-based
  endLine: number; // 1-based
  size: number; // length in characters, used to pick the innermost symbol
  namePosition: { line: number; character: number }; // 0-based
}

export const TOP_LEVEL = '(top level)';
const RETRY_DELAY_MS = 500;

export function isTestFile(file: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export function isSourceFile(file: string): boolean {
  return /\.(js|mjs|cjs|jsx|ts|tsx)$/.test(file)
    && !file.endsWith('.d.ts')
    && !/(^|\/)node_modules\//.test(file);
}

async function loadSymbols(uri: vscode.Uri): Promise<AnySymbol[]> {
  const request = () =>
    vscode.commands.executeCommand<AnySymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri);

  let symbols = await request();
  if (!symbols?.length) {
    // The language server may still be starting.
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    symbols = await request();
  }
  return symbols ?? [];
}

function isFunctionLike(
  kind: vscode.SymbolKind,
  range: vscode.Range,
  document: vscode.TextDocument,
  allowSingleLine: boolean,
): boolean {
  switch (kind) {
    case vscode.SymbolKind.Function:
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
      return true;
    case vscode.SymbolKind.Variable:
    case vscode.SymbolKind.Property:
      return (allowSingleLine || range.end.line > range.start.line) && /=>|\bfunction\b/.test(document.getText(range));
    default:
      return false;
  }
}

function collectFunctions(
  symbols: AnySymbol[],
  document: vscode.TextDocument,
  allowSingleLine = false,
): FunctionSymbol[] {
  const found: FunctionSymbol[] = [];

  for (const symbol of symbols) {
    // Check "children" first: VS Code can return objects that also have "location".
    const isDocumentSymbol = 'children' in symbol;
    const range = isDocumentSymbol ? symbol.range : symbol.location.range;

    if (isFunctionLike(symbol.kind, range, document, allowSingleLine)) {
      const nameStart = isDocumentSymbol ? symbol.selectionRange.start : range.start;
      found.push({
        name: symbol.name,
        startLine: range.start.line + 1,
        endLine: range.end.line + 1,
        size: document.offsetAt(range.end) - document.offsetAt(range.start),
        namePosition: { line: nameStart.line, character: nameStart.character },
      });
    }
    if (isDocumentSymbol) {
      found.push(...collectFunctions(symbol.children, document, allowSingleLine));
    }
  }

  return found;
}

function innermost(functions: FunctionSymbol[], line: number): FunctionSymbol | undefined {
  let best: FunctionSymbol | undefined;
  for (const candidate of functions) {
    if (line >= candidate.startLine && line <= candidate.endLine && (!best || candidate.size < best.size)) {
      best = candidate;
    }
  }
  return best;
}

// Route handlers such as "router.get('/x') callback" are called by the framework.
export function isEntryPoint(name: string): boolean {
  return name.endsWith(' callback') && /^(router|app|server)\.(get|post|put|patch|delete|all|use)\(/.test(name);
}

// A function found around a range of lines.
export interface EnclosingFunction {
  name: string;
  startLine: number;
  endLine: number;
  namePosition: { line: number; character: number };
}

// Returns a lookup for the innermost accepted function that contains the 1-based lines. Multi-line functions are preferred; one-line arrows are used if there is none.
export function createSymbolLocator(): (
  uri: vscode.Uri,
  startLine: number,
  endLine: number,
  accept: (name: string) => boolean,
) => Promise<EnclosingFunction | undefined> {
  const cache = new Map<string, FunctionSymbol[][]>();
  return async (uri, startLine, endLine, accept) => {
    let lists = cache.get(uri.toString());
    if (!lists) {
      const document = await vscode.workspace.openTextDocument(uri);
      const symbols = await loadSymbols(uri);
      lists = [collectFunctions(symbols, document), collectFunctions(symbols, document, true)];
      cache.set(uri.toString(), lists);
    }
    for (const functions of lists) {
      const candidates = functions.filter((candidate) => accept(candidate.name)
        && candidate.startLine <= startLine && candidate.endLine >= endLine);
      const best = innermost(candidates, startLine);
      if (best) {
        const { name, namePosition } = best;
        return { name, namePosition, startLine: best.startLine, endLine: best.endLine };
      }
    }
    return undefined;
  };
}

// Returns a lookup for the name of the function around a 1-based line. Symbols are cached per file.
export function createFunctionLocator(): (uri: vscode.Uri, line: number) => Promise<string> {
  const cache = new Map<string, FunctionSymbol[]>();
  return async (uri, line) => {
    let functions = cache.get(uri.toString());
    if (!functions) {
      const document = await vscode.workspace.openTextDocument(uri);
      // One-line arrows count here, so that calls inside them are attributed to them.
      functions = collectFunctions(await loadSymbols(uri), document, true);
      cache.set(uri.toString(), functions);
    }
    return innermost(functions, line)?.name ?? TOP_LEVEL;
  };
}

function mapFile(
  file: string,
  hunks: DiffHunk[],
  functions: FunctionSymbol[],
  lineCount: number,
): ChangedFunction[] {
  const added = new Set(hunks.flatMap((hunk) => hunk.addedLines));
  const touched = new Set<number>();
  for (const hunk of hunks) {
    // A removal has no current lines, so use the lines on both sides of it.
    const lines = hunk.newCount === 0 ? [hunk.newStart, hunk.newStart + 1] : hunk.addedLines;
    for (const line of lines) {
      if (line >= 1 && line <= lineCount) {
        touched.add(line);
      }
    }
  }

  // The undefined key collects lines that are inside no function.
  const groups = new Map<FunctionSymbol | undefined, number[]>();
  for (const line of [...touched].sort((a, b) => a - b)) {
    const owner = innermost(functions, line);
    const group = groups.get(owner);
    if (group) {
      group.push(line);
    } else {
      groups.set(owner, [line]);
    }
  }

  return [...groups].map(([owner, lines]) => ({
    file,
    name: owner?.name ?? TOP_LEVEL,
    startLine: owner?.startLine ?? lines[0],
    endLine: owner?.endLine ?? lines[lines.length - 1],
    changedLines: lines.filter((line) => added.has(line)),
    namePosition: owner?.namePosition,
  }));
}

export async function mapHunksToFunctions(root: string, hunks: DiffHunk[]): Promise<ChangedFunction[]> {
  const byFile = new Map<string, DiffHunk[]>();
  for (const hunk of hunks) {
    if (isSourceFile(hunk.file)) {
      byFile.set(hunk.file, [...(byFile.get(hunk.file) ?? []), hunk]);
    }
  }

  const results: ChangedFunction[] = [];
  for (const [file, fileHunks] of byFile) {
    const uri = vscode.Uri.file(path.join(root, file));
    const document = await vscode.workspace.openTextDocument(uri);
    const functions = collectFunctions(await loadSymbols(uri), document);
    results.push(...mapFile(file, fileHunks, functions, document.lineCount));
  }

  return results.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine);
}
