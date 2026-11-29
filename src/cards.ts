import * as path from 'node:path';
import * as vscode from 'vscode';
import { computeChangeFacts } from './facts';
import { createSymbolLocator, isEntryPoint, TOP_LEVEL } from './functions';
import { Card, CardKind, ChangedFunction, Connections, DiffHunk } from './types';

const TOP_LEVEL_CONTEXT = 3;

export function isInlineCallback(name: string): boolean {
  return name.endsWith(' callback') && !isEntryPoint(name);
}

// Replaces inline callbacks with their enclosing function, merging changed lines,
// so that each function gets one set of cards.
export async function resolveCardTargets(root: string, functions: ChangedFunction[]): Promise<ChangedFunction[]> {
  const enclosing = createSymbolLocator();
  const targets = new Map<string, ChangedFunction>(); // keyed by file and range

  for (const fn of functions) {
    let target = fn;
    if (isInlineCallback(fn.name)) {
      const uri = vscode.Uri.file(path.join(root, fn.file));
      // A callback with no enclosing function, such as one passed at module level, stands alone.
      const outer = await enclosing(uri, fn.startLine, fn.endLine, (name) => !isInlineCallback(name));
      if (outer) {
        target = { file: fn.file, ...outer, changedLines: fn.changedLines };
      }
    }
    const key = `${target.file}:${target.startLine}-${target.endLine}:${target.name}`;
    const existing = targets.get(key);
    const changedLines = [...new Set([...(existing?.changedLines ?? []), ...target.changedLines])];
    targets.set(key, { ...(existing ?? target), changedLines: changedLines.sort((a, b) => a - b) });
  }

  return [...targets.values()].sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine);
}

// The current-file line that a hunk's removed lines come before.
function removedBefore(hunk: DiffHunk): number {
  // For a removal-only hunk, newStart is the line before the removed block.
  return hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart;
}

interface Segment {
  startLine: number;
  endLine: number;
}

// Numbers the lines of each segment and inserts the removed lines of the selected hunks.
function markedCode(
  document: vscode.TextDocument,
  segments: Segment[],
  added: Set<number>,
  removals: Map<number, string[]>, // keyed by the line they come before
): string {
  const width = String(segments[segments.length - 1]?.endLine ?? 1).length;
  const output: string[] = [];
  const pushRemoved = (before: number) => {
    for (const text of removals.get(before) ?? []) {
      output.push(`- ${' '.repeat(width)} | ${text}`);
    }
  };

  for (const { startLine, endLine } of segments) {
    for (let line = startLine; line <= endLine; line++) {
      pushRemoved(line);
      const marker = added.has(line) ? '+' : ' ';
      output.push(`${marker} ${String(line).padStart(width)} | ${document.lineAt(line - 1).text}`);
    }
  }
  // Removals after the last line of the file.
  if (segments[segments.length - 1]?.endLine === document.lineCount) {
    pushRemoved(document.lineCount + 1);
  }
  return output.join('\n');
}

// One side of the change, rebuilt from marked code: unchanged lines plus those with the given marker.
function versionOf(functionCode: string, marker: '+' | '-'): string {
  return functionCode
    .split('\n')
    .filter((line) => line[0] === ' ' || line[0] === marker)
    .map((line) => line.slice(line.indexOf(' | ') + 3))
    .join('\n');
}

function collectRemovals(hunks: DiffHunk[]): Map<number, string[]> {
  const removals = new Map<number, string[]>();
  for (const hunk of hunks) {
    if (hunk.removedText.length > 0) {
      const before = removedBefore(hunk);
      removals.set(before, [...(removals.get(before) ?? []), ...hunk.removedText]);
    }
  }
  return removals;
}

function range(start: number, end: number): number[] {
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

function allowedLines(file: string, own: number[], card: Pick<Card, 'callers'>): Record<string, number[]> {
  const allowed = new Map<string, Set<number>>([[file, new Set(own)]]);
  for (const window of card.callers) {
    const lines = allowed.get(window.file) ?? new Set<number>();
    range(window.startLine, window.endLine).forEach((line) => lines.add(line));
    allowed.set(window.file, lines);
  }
  return Object.fromEntries([...allowed].map(([name, lines]) => [name, [...lines].sort((a, b) => a - b)]));
}

// The changed top-level lines with a few lines of context, as merged segments.
async function topLevelSegments(
  root: string,
  fn: ChangedFunction,
  hunks: DiffHunk[],
  lineCount: number,
): Promise<{ segments: Segment[]; hunks: DiffHunk[] }> {
  const locate = createSymbolLocator();
  const uri = vscode.Uri.file(path.join(root, fn.file));
  const anchors = new Set(fn.changedLines);
  const selected: DiffHunk[] = [];

  for (const hunk of hunks) {
    if (hunk.newCount > 0) {
      if (hunk.addedLines.some((line) => fn.changedLines.includes(line))) {
        selected.push(hunk);
      }
      continue;
    }
    // A removal is top-level unless one function contains the lines on both sides of it.
    const before = Math.max(1, hunk.newStart);
    const after = Math.min(lineCount, hunk.newStart + 1);
    if (!(await locate(uri, before, after, () => true))) {
      selected.push(hunk);
      anchors.add(before);
      anchors.add(after);
    }
  }

  const segments: Segment[] = [];
  for (const anchor of [...anchors].sort((a, b) => a - b)) {
    const startLine = Math.max(1, anchor - TOP_LEVEL_CONTEXT);
    const endLine = Math.min(lineCount, anchor + TOP_LEVEL_CONTEXT);
    const previous = segments[segments.length - 1];
    if (previous && startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, endLine);
    } else {
      segments.push({ startLine, endLine });
    }
  }
  return { segments, hunks: selected };
}

export async function buildCards(
  root: string,
  fn: ChangedFunction,
  connections: Connections,
  hunks: DiffHunk[],
): Promise<Card[]> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, fn.file)));
  const fileHunks = hunks.filter((hunk) => hunk.file === fn.file);
  const added = new Set(fileHunks.flatMap((hunk) => hunk.addedLines));

  let segments: Segment[];
  let removalHunks: DiffHunk[];
  if (fn.name === TOP_LEVEL) {
    ({ segments, hunks: removalHunks } = await topLevelSegments(root, fn, fileHunks, document.lineCount));
  } else {
    segments = [{ startLine: fn.startLine, endLine: Math.min(fn.endLine, document.lineCount) }];
    // Only removals inside the function: after its first line and no later than its last.
    removalHunks = fileHunks.filter((hunk) => {
      const before = removedBefore(hunk);
      const first = hunk.newCount === 0 ? fn.startLine + 1 : fn.startLine;
      return before >= first && before <= fn.endLine;
    });
  }
  if (segments.length === 0) {
    return [];
  }

  const shown = segments.flatMap((segment) => range(segment.startLine, segment.endLine));
  const cardFunction: ChangedFunction = {
    ...fn,
    startLine: shown[0],
    endLine: shown[shown.length - 1],
    // Includes added lines of nested functions, so that no new line looks unchanged.
    changedLines: shown.filter((line) => added.has(line)),
  };
  const functionCode = markedCode(document, segments, added, collectRemovals(removalHunks));

  // Top-level code is not a function, so no facts are computed for it.
  const changeFacts = fn.name === TOP_LEVEL
    ? []
    : computeChangeFacts(versionOf(functionCode, '-'), versionOf(functionCode, '+'), cardFunction.startLine);

  const card = (kind: CardKind, extra: Pick<Card, 'callers' | 'callees'>): Card => ({
    id: `${kind}:${fn.file}:${fn.name}`,
    kind,
    fn: cardFunction,
    functionCode,
    changeFacts,
    nfrLines: [],
    allowedLines: allowedLines(fn.file, shown, extra),
    ...extra,
  });

  if (fn.name === TOP_LEVEL) {
    return [card('inside', { callers: [], callees: [] })];
  }
  const cards: Card[] = [];
  if (connections.callers.length > 0) {
    cards.push(card('contract', { callers: connections.callers, callees: [] }));
  }
  cards.push(card('inside', { callers: [], callees: connections.callees }));
  return cards;
}

export function renderCard(card: Card): string {
  const lines = [
    `CARD ${card.kind} ${card.id}`,
    `FUNCTION ${card.fn.name}  ${card.fn.file}:${card.fn.startLine}-${card.fn.endLine}`,
    'CHANGE FACTS',
    ...(card.changeFacts.length ? card.changeFacts.map((fact) => `- ${fact}`) : ['- none detected']),
    card.functionCode,
  ];
  if (card.kind === 'contract') {
    lines.push('CALLERS');
    for (const window of card.callers) {
      lines.push(`--- ${window.file} ${window.startLine}-${window.endLine}`, window.code);
    }
  } else {
    lines.push('CALLS');
    // Two methods called on one line produce the same text, so it is listed once.
    lines.push(...new Set(card.callees.map((callee) => `- ${callee.signature}  [${callee.file}]`)));
  }
  lines.push('END CARD');
  return lines.join('\n');
}
