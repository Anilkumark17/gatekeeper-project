import * as path from 'node:path';
import * as vscode from 'vscode';
import { createFunctionLocator, isSourceFile, TOP_LEVEL } from './functions';
import { CallSite, ChangedFunction } from './types';

// Single-line match for import, export-list and require statements.
const IMPORT_LINE = /^\s*(import\b|export\s*\{|.*\brequire\s*\()/;

// Statements matched as a whole, because they can span several lines or only re-export a name.
// Export lists containing calls or nested objects are not matched, so real uses are kept.
const IMPORT_BLOCKS = [
  /^[ \t]*import\b[^;'"()=]*?\bfrom\s*['"][^'"\n]*['"]/gm,
  /^[ \t]*(?:const|let|var)\s*\{[^}=]*\}\s*=\s*require\s*\([^)]*\)/gm,
  /^[ \t]*(?:export|module\.exports\s*=)\s*\{[^{}()]*\}/gm,
  /^[ \t]*(?:export\s+default|module\.exports\s*=|exports\.\w+\s*=)\s*[\w$]+[ \t]*;?[ \t]*\r?$/gm,
];

export async function run<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
  try {
    return await vscode.commands.executeCommand<T>(command, ...args);
  } catch {
    return undefined;
  }
}

// Returns the workspace-relative path, or undefined for files outside the workspace or in node_modules.
export function workspacePath(root: string, uri: vscode.Uri): string | undefined {
  const relative = path.relative(root, uri.fsPath).split(path.sep).join('/');
  const outside = relative === '..' || relative.startsWith('../') || path.isAbsolute(relative);
  return uri.scheme !== 'file' || outside || /(^|\/)node_modules\//.test(relative) ? undefined : relative;
}

function isImportLine(document: vscode.TextDocument, line: number): boolean {
  if (IMPORT_LINE.test(document.lineAt(line).text)) {
    return true;
  }
  const text = document.getText();
  for (const match of IMPORT_BLOCKS.flatMap((pattern) => [...text.matchAll(pattern)])) {
    const first = document.positionAt(match.index).line;
    const last = document.positionAt(match.index + match[0].length).line;
    if (line >= first && line <= last) {
      return true;
    }
  }
  return false;
}

// Without a jsconfig.json or tsconfig.json, the JavaScript language server only searches files it has
// loaded. Opening every file that mentions the name makes its callers visible.
async function loadMentioningFiles(root: string, name: string): Promise<vscode.TextDocument[]> {
  const documents: vscode.TextDocument[] = [];
  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(root, '**/*.{js,mjs,cjs,jsx,ts,tsx}'),
    '**/node_modules/**',
  );
  for (const file of files) {
    try {
      const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
      if (content.includes(name)) {
        documents.push(await vscode.workspace.openTextDocument(file));
      }
    } catch {
      // Skip unreadable files.
    }
  }
  return documents;
}

const MAX_DEFINITION_HOPS = 8;

// Names too short or too common for a text match to mean anything.
const MIN_TEXT_MATCH_LENGTH = 4;
const COMMON_NAMES = new Set(['map', 'filter', 'get', 'set', 'run', 'init', 'handle']);

// Follows go-to-definition from a position, through import and export bindings, to the changed function.
async function resolvesTo(
  uri: vscode.Uri,
  position: vscode.Position,
  target: vscode.Uri,
  targetPosition: vscode.Position,
): Promise<boolean> {
  for (let hop = 0; hop < MAX_DEFINITION_HOPS; hop++) {
    const definitions = await run<(vscode.Location | vscode.LocationLink)[]>(
      'vscode.executeDefinitionProvider', uri, position,
    );
    const first = definitions?.[0];
    if (!first) {
      return false;
    }
    const nextUri = 'targetUri' in first ? first.targetUri : first.uri;
    const next = ('targetUri' in first ? first.targetSelectionRange ?? first.targetRange : first.range).start;
    if (nextUri.fsPath === target.fsPath && next.line === targetPosition.line) {
      return true;
    }
    if (nextUri.fsPath === uri.fsPath && next.isEqual(position)) {
      return false;
    }
    uri = nextUri;
    position = next;
  }
  return false;
}

export async function findCallSites(root: string, fn: ChangedFunction): Promise<CallSite[]> {
  if (fn.name === TOP_LEVEL || !fn.namePosition) {
    return [];
  }
  const uri = vscode.Uri.file(path.join(root, fn.file));
  const position = new vscode.Position(fn.namePosition.line, fn.namePosition.character);
  const sites = new Map<string, CallSite>(); // keyed by file and line
  const mentioning = await loadMentioningFiles(root, fn.name);

  const items = await run<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, position);
  if (items?.length) {
    const calls = await run<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', items[0]);
    for (const { from, fromRanges } of calls ?? []) {
      const file = workspacePath(root, from.uri);
      if (file === undefined) {
        continue;
      }
      // A call outside any function is reported as coming from the file or module itself.
      const isModule = from.kind === vscode.SymbolKind.File || from.kind === vscode.SymbolKind.Module
        || from.name === path.basename(from.uri.fsPath);
      for (const range of fromRanges) {
        const line = range.start.line + 1;
        sites.set(`${file}:${line}`, { file, line, callerName: isModule ? TOP_LEVEL : from.name, kind: 'call' });
      }
    }
  }

  const references = await run<vscode.Location[]>('vscode.executeReferenceProvider', uri, position);
  const locate = createFunctionLocator();
  for (const location of references ?? []) {
    const file = workspacePath(root, location.uri);
    const line = location.range.start.line + 1;
    if (file === undefined || sites.has(`${file}:${line}`)) {
      continue;
    }
    if (file === fn.file && line >= fn.startLine && line <= fn.endLine) {
      continue; // the definition itself
    }
    try {
      const document = await vscode.workspace.openTextDocument(location.uri);
      if (isImportLine(document, line - 1)) {
        continue;
      }
      sites.set(`${file}:${line}`, { file, line, callerName: await locate(location.uri, line), kind: 'reference' });
    } catch {
      // The file could not be read; keep what was found.
    }
  }

  // The language server does not link uses across files for "module.exports = { name }",
  // so also check where each occurrence of the name in other files is defined.
  const escaped = fn.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const occurrence = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g');
  for (const document of mentioning) {
    const file = workspacePath(root, document.uri);
    if (file === undefined || file === fn.file) {
      continue;
    }
    for (const match of document.getText().matchAll(occurrence)) {
      const start = document.positionAt(match.index);
      const line = start.line + 1;
      if (sites.has(`${file}:${line}`) || isImportLine(document, start.line)) {
        continue;
      }
      if (await resolvesTo(document.uri, start, uri, position)) {
        const after = document.lineAt(start.line).text.slice(start.character + fn.name.length);
        const kind = /^\s*(\?\.)?\(/.test(after) ? 'call' : 'reference';
        sites.set(`${file}:${line}`, { file, line, callerName: await locate(document.uri, line), kind });
      }
    }
  }

  // Last resort: unverified text matches that look like calls.
  if (fn.name.length >= MIN_TEXT_MATCH_LENGTH && !COMMON_NAMES.has(fn.name)) {
    const callText = new RegExp(`(?<![\\w$])${escaped}\\s*\\(`, 'g');
    for (const document of mentioning) {
      const file = workspacePath(root, document.uri);
      if (file === undefined || !isSourceFile(file)) {
        continue;
      }
      for (const match of document.getText().matchAll(callText)) {
        const start = document.positionAt(match.index);
        const line = start.line + 1;
        const ownDefinition = file === fn.file && line >= fn.startLine && line <= fn.endLine;
        if (ownDefinition || sites.has(`${file}:${line}`) || isImportLine(document, start.line)) {
          continue;
        }
        sites.set(`${file}:${line}`, { file, line, callerName: await locate(document.uri, line), kind: 'possible' });
      }
    }
  }

  return [...sites.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
