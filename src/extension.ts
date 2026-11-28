import * as vscode from 'vscode';
import { findCallSites } from './callers';
import { buildConnections } from './connections';
import { mapHunksToFunctions, TOP_LEVEL } from './functions';
import { getDiffHunks } from './git';

// Route handlers such as "router.get('/x') callback" are called by the framework.
const ENTRY_POINT = /^(router|app|server)\.(get|post|put|patch|delete|all|use)\(/;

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
      const hunks = await getDiffHunks(folder.uri.fsPath);
      const functions = await mapHunksToFunctions(folder.uri.fsPath, hunks);
      if (functions.length === 0) {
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
          output.appendLine(ENTRY_POINT.test(fn.name)
            ? '    entry point: called by the framework'
            : '    inline callback: reviewed with its enclosing function');
          continue;
        }
        const sites = await findCallSites(folder.uri.fsPath, fn);
        if (sites.length === 0) {
          output.appendLine('    no callers found');
        }
        for (const site of sites) {
          const verb = { call: 'called from', reference: 'used at', possible: 'possible call at' }[site.kind];
          const note = site.kind === 'possible' ? ', unverified' : '';
          output.appendLine(`    ${verb} ${site.file}:${site.line}  (in ${site.callerName}${note})`);
        }

        const { callers, callees, omittedCallers } = await buildConnections(folder.uri.fsPath, fn, sites);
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
    } catch (error) {
      output.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  context.subscriptions.push(output, review);
}

export function deactivate() {}
