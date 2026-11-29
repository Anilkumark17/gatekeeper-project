import * as path from 'node:path';
import * as vscode from 'vscode';
import { run, workspacePath } from './callers';
import { isSourceFile, isTestFile, TOP_LEVEL } from './functions';
import { CalleeSignature, CallerWindow, CallSite, ChangedFunction, Connections } from './types';

const WINDOW_RADIUS = 8;
const MAX_WINDOWS = 3;
const MAX_SIGNATURE_LENGTH = 120; // single lines
const MAX_FULL_SIGNATURE_LENGTH = 160; // signatures read up to the closing parenthesis
const MAX_SIGNATURE_SCAN = 4000;

// Top-level code and callbacks are not looked up on their own.
export function hasOwnConnections(fn: ChangedFunction): boolean {
  return fn.name !== TOP_LEVEL && !fn.name.endsWith(' callback');
}

interface Range {
  startLine: number; // 1-based
  endLine: number; // 1-based
  callLines: number[]; // ascending
}

function numberedLines(document: vscode.TextDocument, range: Range): string {
  const width = String(range.endLine).length;
  const lines: string[] = [];
  for (let line = range.startLine; line <= range.endLine; line++) {
    const marker = range.callLines.includes(line) ? '>' : ' ';
    lines.push(`${marker} ${String(line).padStart(width)} | ${document.lineAt(line - 1).text}`);
  }
  return lines.join('\n');
}

// Builds the windows for one file, merging those that overlap or touch.
async function fileWindows(root: string, file: string, callLines: number[]): Promise<CallerWindow[]> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, file)));
  const ranges: Range[] = [];

  for (const callLine of [...callLines].sort((a, b) => a - b)) {
    if (callLine > document.lineCount) {
      continue;
    }
    const startLine = Math.max(1, callLine - WINDOW_RADIUS);
    const endLine = Math.min(document.lineCount, callLine + WINDOW_RADIUS);
    const previous = ranges[ranges.length - 1];
    if (previous && startLine <= previous.endLine + 1) {
      previous.endLine = endLine;
      previous.callLines.push(callLine);
    } else {
      ranges.push({ startLine, endLine, callLines: [callLine] });
    }
  }

  return ranges.map((range) => ({
    file,
    callLine: range.callLines[0],
    startLine: range.startLine,
    endLine: range.endLine,
    code: numberedLines(document, range),
  }));
}

async function callerWindows(root: string, sites: CallSite[]): Promise<CallerWindow[]> {
  const byFile = new Map<string, number[]>();
  for (const site of sites) {
    byFile.set(site.file, [...(byFile.get(site.file) ?? []), site.line]);
  }

  const windows: CallerWindow[] = [];
  for (const [file, lines] of [...byFile].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      windows.push(...await fileWindows(root, file, lines));
    } catch {
      // The file could not be read; keep the other windows.
    }
  }
  return windows;
}

// Lower is kept first: other files, then route registrations, then the rest.
function priority(window: CallerWindow, fn: ChangedFunction): number {
  if (window.file !== fn.file) {
    return 0;
  }
  return /\b(router|app)\./.test(window.code) ? 1 : 2;
}

// The declaration line, without its body.
function declarationSignature(line: string): string {
  const text = line.trim();
  const arrow = text.indexOf('=>');
  const brace = text.indexOf('{');
  const cut = arrow >= 0 ? text.slice(0, arrow + 2) : brace >= 0 ? text.slice(0, brace) : text;
  return cut.trim().slice(0, MAX_SIGNATURE_LENGTH);
}

// The declaration from the target's line through the ")" that closes its parameter list.
function functionSignature(document: vscode.TextDocument, name: vscode.Position): string {
  const lineStart = new vscode.Position(name.line, 0);
  const text = document.getText().slice(document.offsetAt(lineStart), document.offsetAt(lineStart) + MAX_SIGNATURE_SCAN);
  const open = text.indexOf('(', name.character);
  const arrow = text.indexOf('=>', name.character);
  // No parameter list, or an arrow with a bare parameter such as "x => ...".
  if (open < 0 || (arrow >= 0 && arrow < open)) {
    return declarationSignature(document.lineAt(name.line).text);
  }

  // Strings and comments are matched whole, so brackets inside them are not counted.
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|[()]/g;
  token.lastIndex = open;
  let depth = 0;
  let kept = '';
  let copied = 0;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (match[0].startsWith('//') || match[0].startsWith('/*')) {
      kept += text.slice(copied, match.index) + ' ';
      copied = token.lastIndex;
    } else if (match[0] === '(') {
      depth++;
    } else if (match[0] === ')' && --depth === 0) {
      const arrowAfter = /^\s*=>/.exec(text.slice(token.lastIndex));
      const end = token.lastIndex + (arrowAfter?.[0].length ?? 0);
      return shorten(kept + text.slice(copied, end));
    }
  }
  return shorten(kept + text.slice(copied));
}

function shorten(signature: string): string {
  const text = signature.replace(/\s+/g, ' ').trim();
  return text.length > MAX_FULL_SIGNATURE_LENGTH ? `${text.slice(0, MAX_FULL_SIGNATURE_LENGTH - 3)}...` : text;
}

// The call hierarchy omits method calls on untyped objects, such as db.query() or res.json().
// A method call in the function with no known definition is therefore listed as external.
async function unresolvedMethodCalls(uri: vscode.Uri, fn: ChangedFunction): Promise<CalleeSignature[]> {
  const document = await vscode.workspace.openTextDocument(uri);
  const start = document.offsetAt(new vscode.Position(fn.startLine - 1, 0));
  const end = document.offsetAt(document.lineAt(fn.endLine - 1).range.end);
  // Blank out comments and strings, keeping offsets, so their contents are not read as calls.
  const code = document.getText().slice(start, end).replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
    (match) => match.replace(/[^\n]/g, ' '),
  );

  const found: CalleeSignature[] = [];
  for (const match of code.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\(/g)) {
    const name = match[1];
    const position = document.positionAt(start + match.index + match[0].indexOf(name));
    const definitions = await run<unknown[]>('vscode.executeDefinitionProvider', uri, position);
    // undefined means the lookup failed, so nothing is concluded from it.
    if (definitions && definitions.length === 0) {
      const signature = document.lineAt(position.line).text.trim().slice(0, MAX_SIGNATURE_LENGTH);
      found.push({ name, file: '(external)', signature });
    }
  }
  return found;
}

async function findCallees(root: string, fn: ChangedFunction): Promise<CalleeSignature[]> {
  if (!fn.namePosition || !hasOwnConnections(fn)) {
    return [];
  }
  const uri = vscode.Uri.file(path.join(root, fn.file));
  const position = new vscode.Position(fn.namePosition.line, fn.namePosition.character);

  const items = await run<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, position);
  const calls = items?.length
    ? await run<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', items[0])
    : undefined;

  const callees = new Map<string, CalleeSignature>(); // keyed by name and file
  for (const { to, fromRanges } of calls ?? []) {
    try {
      const target = workspacePath(root, to.uri);
      const local = target !== undefined && isSourceFile(target);
      const file = local ? target : '(external)';
      const key = `${to.name}\0${file}`;
      if (callees.has(key)) {
        continue;
      }
      // A local callee is described by its declaration, an external one by the line that calls it.
      const document = await vscode.workspace.openTextDocument(local ? to.uri : uri);
      const line = local ? to.selectionRange.start.line : fromRanges[0]?.start.line;
      if (line === undefined) {
        continue;
      }
      const text = document.lineAt(line).text;
      let signature: string;
      if (!local) {
        signature = text.trim().slice(0, MAX_SIGNATURE_LENGTH);
      } else if (to.kind === vscode.SymbolKind.Class) {
        signature = declarationSignature(text);
      } else {
        signature = functionSignature(document, to.selectionRange.start);
      }
      callees.set(key, { name: to.name, file, signature });
    } catch {
      // The target could not be read; keep what was found.
    }
  }
  try {
    for (const callee of await unresolvedMethodCalls(uri, fn)) {
      const key = `${callee.name}\0${callee.file}`;
      if (!callees.has(key)) {
        callees.set(key, callee);
      }
    }
  } catch {
    // Keep what the call hierarchy found.
  }
  return [...callees.values()];
}

export async function buildConnections(
  root: string,
  fn: ChangedFunction,
  sites: CallSite[],
  includeTests = false,
): Promise<Connections> {
  const verified = sites.filter((site) => site.kind !== 'possible' && (includeTests || !isTestFile(site.file)));
  const windows = await callerWindows(root, verified);
  // The sort is stable, so equal priorities stay in file and line order.
  windows.sort((a, b) => priority(a, fn) - priority(b, fn));

  return {
    callers: windows.slice(0, MAX_WINDOWS),
    callees: await findCallees(root, fn),
    omittedCallers: Math.max(0, windows.length - MAX_WINDOWS),
    possibleCallers: sites.filter((site) => site.kind === 'possible'),
  };
}
