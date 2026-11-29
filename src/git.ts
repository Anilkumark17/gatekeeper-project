import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { DiffHunk } from './types';

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', ...args],
      // LC_ALL=C keeps error messages in English so they can be matched.
      { cwd: root, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function checkRepo(root: string): Promise<void> {
  try {
    await git(root, ['rev-parse', '--git-dir']);
  } catch (error) {
    if (error instanceof Error && /not a git repository/i.test(error.message)) {
      throw new Error('Not a git repository');
    }
    throw error;
  }
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch {
    throw new Error('No commits yet: make an initial commit first');
  }
}

function parseDiff(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const lines = diff.split('\n');
  let file: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      file = undefined;
      continue;
    }
    if (line.startsWith('+++ ')) {
      // Git adds a trailing tab to paths with spaces, and quotes unusual paths.
      const target = line.slice(4).replace(/\t$/, '').replace(/^"(.*)"$/, '$1');
      file = target.startsWith('b/') ? target.slice(2) : undefined; // /dev/null: deleted
      continue;
    }

    const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!header || file === undefined) {
      continue;
    }

    let oldLeft = Number(header[1] ?? 1);
    const newStart = Number(header[2]);
    const newCount = Number(header[3] ?? 1);
    let newLeft = newCount;
    let newLine = newStart;
    const addedLines: number[] = [];
    let removedCount = 0;
    const removedText: string[] = [];

    // Consume the body by the header counts, so content such as "++ x" is not read as a header.
    while ((oldLeft > 0 || newLeft > 0) && i + 1 < lines.length) {
      const body = lines[++i];
      const marker = body[0];
      if (marker === '+') {
        addedLines.push(newLine++);
        newLeft--;
      } else if (marker === '-') {
        removedCount++;
        removedText.push(body.slice(1).replace(/\r$/, ''));
        oldLeft--;
      }
      // Anything else is "\ No newline at end of file".
    }

    hunks.push({ file, newStart, newCount, addedLines, removedCount, removedText, untracked: false });
  }

  return hunks;
}

async function untrackedHunks(root: string): Promise<DiffHunk[]> {
  const list = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const hunks: DiffHunk[] = [];

  for (const file of list.split('\0').filter(Boolean)) {
    const fullPath = path.join(root, file);
    // Skips nested repositories (listed as directories) and symlinks.
    if (!(await lstat(fullPath)).isFile()) {
      continue;
    }
    const content = await readFile(fullPath, 'utf8');
    if (content === '' || content.includes('\0')) {
      continue;
    }
    const count = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    hunks.push({
      file,
      newStart: 1,
      newCount: count,
      addedLines: Array.from({ length: count }, (_, index) => index + 1),
      removedCount: 0,
      removedText: [],
      untracked: true,
    });
  }

  return hunks;
}

export async function getDiffHunks(root: string): Promise<DiffHunk[]> {
  await checkRepo(root);
  const diff = await git(root, [
    // Override user settings that would change the "b/" path prefix.
    '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false',
    'diff', 'HEAD', '--unified=0', '--no-color', '--no-ext-diff', '-M',
    // Paths relative to the workspace, even when it is a subfolder of the repo.
    '--relative',
  ]);
  return [...parseDiff(diff), ...(await untrackedHunks(root))];
}
