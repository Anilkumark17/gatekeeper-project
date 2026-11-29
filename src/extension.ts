import * as vscode from 'vscode';
import { findCallSites } from './callers';
import { buildCards, renderCard, resolveCardTargets } from './cards';
import { buildConnections } from './connections';
import { isEntryPoint, isTestFile, mapHunksToFunctions, TOP_LEVEL } from './functions';
import { getDiffHunks } from './git';
import { ChangedFunction, Connections } from './types';

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('GateKeeper');

  const review = vscode.commands.registerCommand('gatekeeper.reviewChanges', async () => {
    output.show(true);

    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      output.appendLine('Open a project folder first.');
      return;
    }

    output.appendLine(`[${new Date().toLocaleTimeString()}] Review started: ${folder.uri.fsPath}`);

    try {
      const root = folder.uri.fsPath;
      const timing = { diff: 0, functions: 0, callers: 0, connections: 0, cards: 0 };
      const timed = async <T>(phase: keyof typeof timing, work: () => Promise<T>): Promise<T> => {
        const start = Date.now();
        try {
          return await work();
        } finally {
          timing[phase] += Date.now() - start;
        }
      };
      // Connections already built while printing, reused for the cards.
      const found = new Map<string, Connections>();
      const keyOf = (fn: ChangedFunction) => `${fn.file}:${fn.startLine}-${fn.endLine}:${fn.name}`;

      const hunks = await timed('diff', () => getDiffHunks(root));
      const changedFunctions = await timed('functions', () => mapHunksToFunctions(root, hunks));
      const includeTests = vscode.workspace.getConfiguration('gatekeeper', folder.uri).get('includeTests', false);
      const functions = changedFunctions.filter((fn) => includeTests || !isTestFile(fn.file));
      const skipped = changedFunctions.length - functions.length;
      if (skipped > 0) {
        output.appendLine(`Skipped ${skipped} changed entries in test files (gatekeeper.includeTests is off).`);
      }
      if (changedFunctions.length === 0) {
        output.appendLine('No code changes in source files.');
      }
      const connectionsStart = Date.now();
      for (const fn of functions) {
        const changed = fn.changedLines.join(', ') || 'removed lines';
        output.appendLine(`${fn.file} :: ${fn.name} (${fn.startLine}-${fn.endLine})  changed: ${changed}`);

        if (fn.name === TOP_LEVEL) {
          output.appendLine('    top-level code: no callers');
          continue;
        }
        if (fn.name.endsWith(' callback')) {
          output.appendLine(isEntryPoint(fn.name)
            ? '    entry point: called by the framework'
            : '    inline callback: reviewed with its enclosing function');
          continue;
        }
        const sites = await timed('callers', () => findCallSites(root, fn));
        if (sites.length === 0) {
          output.appendLine('    no callers found');
        }
        for (const site of sites) {
          const verb = { call: 'called from', reference: 'used at', possible: 'possible call at' }[site.kind];
          const note = site.kind === 'possible' ? ', unverified' : '';
          output.appendLine(`    ${verb} ${site.file}:${site.line}  (in ${site.callerName}${note})`);
        }

        const connections = await timed('connections', () => buildConnections(root, fn, sites, includeTests));
        found.set(keyOf(fn), connections);
        const { callers, callees, omittedCallers } = connections;
        output.appendLine(`    caller windows: ${callers.length} shown, ${omittedCallers} omitted`);
        for (const window of callers) {
          output.appendLine(`      --- ${window.file} ${window.startLine}-${window.endLine}`);
          for (const line of window.code.split('\n')) {
            output.appendLine(`        ${line}`);
          }
        }
        const calls = callees.map((callee) =>
          callee.file === '(external)' ? `${callee.signature} (external)` : callee.signature);
        output.appendLine(`    calls: ${calls.join(' | ') || 'none'}`);
      }
      if (functions.length > 0) {
        output.appendLine(`Connections found in ${Date.now() - connectionsStart} ms`);
      }

      const targets = await timed('cards', () => resolveCardTargets(root, functions));
      const cardIds = new Set<string>();
      for (const target of targets) {
        let connections = found.get(keyOf(target));
        if (!connections) {
          // An enclosing function that was not listed itself, or code with nothing to look up.
          const sites = target.name === TOP_LEVEL || target.name.endsWith(' callback')
            ? []
            : await timed('callers', () => findCallSites(root, target));
          connections = await timed('connections', () => buildConnections(root, target, sites, includeTests));
        }
        const built = connections;
        for (const card of await timed('cards', () => buildCards(root, target, built, hunks))) {
          // Findings refer to cards by id, so same-named functions in one file get the start line added.
          if (cardIds.has(card.id)) {
            card.id = `${card.id}:${card.fn.startLine}`;
          }
          cardIds.add(card.id);
          const text = renderCard(card);
          output.appendLine(text);
          output.appendLine(`    ~${Math.ceil(text.length / 4)} tokens`);
        }
      }
      output.appendLine(`Timing: ${Object.entries(timing).map(([phase, ms]) => `${phase} ${ms} ms`).join(' | ')}`);
    } catch (error) {
      output.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  context.subscriptions.push(output, review);
}

export function deactivate() {}
