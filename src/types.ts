// A function touched by the git diff, located in the current version of its file.
export interface ChangedFunction {
  file: string; // workspace-relative path
  name: string;
  startLine: number; // 1-based, current file
  endLine: number; // 1-based, current file
  changedLines: number[]; // lines marked + inside the function
  namePosition?: { line: number; character: number }; // 0-based position of the symbol name
}

// The code surrounding one call site of a changed function.
export interface CallerWindow {
  file: string;
  callLine: number; // exact line of the call
  startLine: number; // callLine - 8, clamped to the file
  endLine: number; // callLine + 8, clamped to the file
  code: string; // numbered lines of the window
}

// The signature of a function that a changed function calls.
export interface CalleeSignature {
  name: string;
  file: string;
  signature: string; // e.g. "findUserById(id)"
}

// The kind of review a card asks the model to perform.
export type CardKind = 'contract' | 'inside';

// A small, self-contained review unit sent to the model.
export interface Card {
  id: string; // e.g. "contract:src/services/userService.js:getUser"
  kind: CardKind;
  fn: ChangedFunction;
  functionCode: string; // numbered lines with + and - markers
  changeFacts: string[]; // computed by code
  callers: CallerWindow[];
  callees: CalleeSignature[];
  nfrLines: string[];
  allowedLines: Record<string, number[]>; // file -> lines a finding may cite
}

// The non-functional requirement category a finding belongs to.
export type Nfr = 'Reliability' | 'Security' | 'Performance' | 'Maintainability';

// How serious a finding is.
export type Severity = 'high' | 'medium' | 'low';

// A single issue reported against a card.
export interface Finding {
  cardId: string;
  file: string;
  line: number;
  quotedCode: string; // must match the real line text
  nfr: Nfr;
  severity: Severity;
  problem: string; // max 25 words
  fix: string;
  group: 'In your change' | 'Affects callers';
}

// One contiguous block of changes in one file, in current-file line numbers.
export interface DiffHunk {
  file: string; // workspace-relative path, forward slashes
  newStart: number; // 1-based first line in the current file
  newCount: number; // 0 when the hunk only removes lines
  addedLines: number[]; // exact current-file line numbers of + lines
  removedCount: number; // number of - lines
  removedText: string[]; // text of each - line, in order
  untracked: boolean; // true for files git does not track yet
}

// One place in the workspace that calls or uses a changed function.
export interface CallSite {
  file: string; // workspace-relative path
  line: number; // 1-based line of the call or use
  callerName: string; // enclosing function name, or "(top level)"
  // reference = passed as a value, e.g. router.get('/x', handler); possible = unverified text match
  kind: 'call' | 'reference' | 'possible';
}

// Everything connected to one changed function, ready for the card builder.
export interface Connections {
  callers: CallerWindow[];
  callees: CalleeSignature[];
  omittedCallers: number; // verified callers not shown because of the cap
  possibleCallers: CallSite[]; // unverified leads, never sent to the model
}
