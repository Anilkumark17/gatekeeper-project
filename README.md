# GateKeeper

A VS Code extension for local review of changed code **and the code connected to it**.

A diff shows what changed, but not what depends on it. GateKeeper finds the changed functions, who calls them and what they call, so a reviewer can judge a change in context.

> **Status: in development.** The context pipeline works: diff, changed functions, callers, callees, change facts and review cards. GateKeeper does **not review code yet**. It makes no model calls, and its own code makes no network requests.

## Contents

- [Pipeline](#pipeline)
- [Setup and usage](#setup-and-usage)
- [Reading the output](#reading-the-output)
- [How it works](#how-it-works)
- [Engineering decisions](#engineering-decisions)
- [Known limitations](#known-limitations)
- [Development](#development)

## Pipeline

```mermaid
flowchart TD
    A[git diff and untracked files] -->|DiffHunk| B[Map lines to functions]
    B -->|ChangedFunction| C[Find call sites]
    C -->|CallSite| D[Build caller windows and callee list]
    D -->|Connections| F[Build cards and change facts]
    F -->|Card| E[Output channel]
    F -.->|planned| G[Local Qwen model through Ollama]
    G -.->|Finding| H[Verify and show findings]
```

| Stage | Module | Status |
|---|---|---|
| Read changed line ranges | [src/git.ts](src/git.ts) | Implemented |
| Map changes to functions | [src/functions.ts](src/functions.ts) | Implemented |
| Find call sites | [src/callers.ts](src/callers.ts) | Implemented, [with gaps](#known-limitations) |
| Build caller windows and callee list | [src/connections.ts](src/connections.ts) | Implemented, [with gaps](#known-limitations) |
| Run the command and print results | [src/extension.ts](src/extension.ts) | Implemented |
| Compute change facts | [src/facts.ts](src/facts.ts) | Implemented |
| Build and print cards | [src/cards.ts](src/cards.ts) | Implemented |
| Review cards with a local model | | Not started |
| Verify and show findings | | Not started (types defined) |

Shared data contracts are in [src/types.ts](src/types.ts).

## Setup and usage

GateKeeper is not published or packaged as an installable extension. You run it from this source folder, and it analyses **another project** that you open in a second VS Code window.

| Window | Folder open | Purpose |
|---|---|---|
| Your normal VS Code window | GateKeeper source | Build and start the extension |
| **Extension Development Host** | The project you want to analyse | Run the command and read the results |

You don't need to copy anything into the other project or add files to it.

### 1. Install the requirements

- VS Code 1.146.0 or later
- Node.js with npm
- git on `PATH`

Ollama and API keys are not needed yet. To check the tools:

```powershell
node --version
npm --version
git --version
```

### 2. Build GateKeeper (first time)

In a terminal, go to the GateKeeper folder that contains `package.json`:

```powershell
cd <path-to-gatekeeper>
npm install
npm run compile
```

### 3. Start the extension

1. In VS Code, select **File > Open Folder** and choose that same folder. If you open its parent folder, **F5** will not find the launch configuration.
2. Press **F5** (**Fn+F5** on some laptops), or open **Run and Debug**, select **Run Extension** and click the green play button.
3. Wait for the window titled **[Extension Development Host]**.

### 4. Analyse your project

In the **Extension Development Host** window:

1. Select **File > Open Folder** and choose your project.
2. Check that the project is ready:
   - It is a git repository with at least one commit.
   - It has JavaScript or TypeScript changes since that commit, staged or unstaged. New files count if git does not ignore them.
   - All files are saved.
   If the project is already open in another VS Code window, close that window first. VS Code does not open the same folder twice.
3. Press **Ctrl+Shift+P**, type `GateKeeper` and select **GateKeeper: Review changes**.
4. Read the results in the **Output** panel, in the **GateKeeper** channel.

GateKeeper compares your files with the last commit (`HEAD`). It does not compare branches. Once you commit a change, it no longer appears.

The command only reads your project. It does not edit files or run your code. You don't need to install your project's dependencies for the command to run, but the language server may find less without them.

### Example: try it on a small project

This creates a three-file project with one uncommitted change. Run it in PowerShell, from a folder that is **not** inside a git repository:

```powershell
mkdir gatekeeper-demo\src
cd gatekeeper-demo

@'
function findUserById(id) {
  return { id };
}

module.exports = { findUserById };
'@ | Set-Content -Encoding ascii src\userRepo.js

@'
const { findUserById } = require('./userRepo');

function getUser(id) {
  return findUserById(id);
}

module.exports = { getUser };
'@ | Set-Content -Encoding ascii src\userService.js

@'
const { getUser } = require('./userService');

function showUser(req, res) {
  res.json(getUser(req.params.id));
}

module.exports = { showUser };
'@ | Set-Content -Encoding ascii src\userController.js

git init
git add .
git commit -m "Initial commit"

# Make a change for GateKeeper to find
(Get-Content src\userService.js) -replace 'findUserById\(id\)', 'findUserById(Number(id))' |
  Set-Content -Encoding ascii src\userService.js
```

If `git commit` asks who you are, set `git config user.name` and `git config user.email` in this folder, then commit again before making the change.

Open `gatekeeper-demo` in the Extension Development Host and run the command. Apart from the time, folder path and duration, the start of the output should look like this (review cards and a timing line follow):

```
[<time>] Review started: <path>\gatekeeper-demo
src/userService.js :: getUser (3-5)  changed: 4
    called from src/userController.js:4  (in showUser)
    caller windows: 1 shown, 0 omitted
      --- src/userController.js 1-8
          1 | const { getUser } = require('./userService');
          2 | 
          3 | function showUser(req, res) {
        > 4 |   res.json(getUser(req.params.id));
          5 | }
          6 | 
          7 | module.exports = { showUser };
          8 | 
    calls: function findUserById(id)
Connections found in <ms> ms
```

It shows that you changed `getUser`, that `showUser` depends on it, and that it calls `findUserById`.

### After changing GateKeeper's code

1. Run `npm run compile`, or keep `npm run watch` running.
2. In the Extension Development Host window, press **Ctrl+R** to reload.
3. Run the command again.

### Troubleshooting

| Problem | What to do |
|---|---|
| **F5** does nothing or finds no configuration | Open the folder containing `package.json`, not its parent. Try **Fn+F5** or **Run and Debug** |
| The command is not in the Command Palette | Run it in the **Extension Development Host** window. Keep the `>` before `GateKeeper` |
| No output is visible | Select **View > Output**, then choose **GateKeeper** from the list in the panel |
| `Open a project folder first.` | Use **File > Open Folder** in the Development Host window |
| `Error: Not a git repository` | Open a folder inside a git repository |
| `Error: No commits yet...` | Make an initial commit |
| `No code changes in source files.` | Save your files, and check for uncommitted JavaScript or TypeScript changes with `git status` |
| Callers are missing on the first run | The language server may still be starting. Wait a few seconds and run it again. If they are still missing, see [Known limitations](#known-limitations) |
| Your code changes have no effect | Compile, then reload the Development Host window with **Ctrl+R** |

## Reading the output

Abridged example:

```
[4:14:52 PM] Review started: <folder>
src/users.js :: findUser (4-7)  changed: 5
    called from src/server.js:9  (in warm)
    called from src/users.js:10  (in getUser)
    possible call at src/other.js:2  (in (top level), unverified)
    caller windows: 2 shown, 0 omitted
      --- src/server.js 1-14
           8 | async function warm() {
        >  9 |   await findUser(1);
          10 |   await findUser(2);
      ...
    calls: function formatName(user, { upper = false } = {}) | const rows = await db.query(...); (external)
Connections found in 329 ms
```

### Test files

By default, changed functions in test files are skipped, and test files are left out of caller windows. The output reports how many entries were skipped. Set `gatekeeper.includeTests` to `true` to include them. The list of call sites, including `possible` ones, can still name test files when the setting is off.

Test files are files under `test/`, `tests/` or `__tests__/`, and files named `*.test.*` or `*.spec.*`.

### Cards

After the per-function results, GateKeeper prints the review cards. A card is the unit that will be sent to the model. Each starts with `CARD <kind> <id>`, ends with `END CARD`, and is followed by an estimated token count (characters divided by 4). The id begins with the kind, so the kind appears twice in the heading.

| Card | Contains | When it is built |
|---|---|---|
| `contract` | Function code, change facts, caller windows | The function has at least one verified caller window |
| `inside` | Function code, change facts, callee signatures | Every card target with code to show |

In card code, `+` marks an added line and `-` a removed line. The last line of a run is `Timing:`, with the time spent in each phase.

Each function starts with `<file> :: <name> (<start>-<end>)  changed: <lines>`. `removed lines` replaces the numbers when the function has no added lines.

| Line | Meaning |
|---|---|
| `called from` | Call found through the language server or confirmed by go-to-definition |
| `used at` | Use that is not a call, such as `router.get('/x', handler)` |
| `possible call at ... unverified` | Text match only. It may be wrong |
| `>` in a window | A verified call or use |
| `(external)` | A callee outside workspace source files, shown as the line that calls it |
| `no callers found` | Nothing was found. This does **not** prove that nothing calls the function |
| `entry point: called by the framework` | A `router`, `app` or `server` route callback |
| `inline callback: reviewed with its enclosing function` | Any other callback |
| `top-level code: no callers` | Changes outside every function. No lookup runs |

| Message | Cause |
|---|---|
| `Open a project folder first.` | No folder is open |
| `No code changes in source files.` | No changes, or none in supported source files |
| `Error: Not a git repository` | The folder is not in a git repository |
| `Error: No commits yet: make an initial commit first` | `HEAD` does not exist |

Other failures that stop a run appear as `Error: <message>`. A failed language server lookup does not stop the run, so its results are simply missing.

## How it works

### 1. Changed lines: `getDiffHunks`

- **Tracked files:** parses `git diff HEAD --unified=0`, which covers staged and unstaged changes. Each hunk body is read using the line counts in its header.
- **Untracked files:** each file that git does not ignore becomes one hunk covering all its lines.
- **Output:** `DiffHunk[]`, with current-file line numbers for added lines, plus the count and text of removed lines.

### 2. Changed functions: `mapHunksToFunctions`

- **File filter:** `.js .mjs .cjs .jsx .ts .tsx`, excluding `.d.ts` and `node_modules`.
- **Symbols:** requested from VS Code, with one retry after 500 ms in case the language server is still starting.
- **What counts as a function:** functions, methods, constructors, and multi-line variables or properties containing `=>` or `function`.
- **Mapping:** each touched line goes to the smallest function containing it. A removal touches the lines on both sides. Lines outside every function are grouped as `(top level)`.

### 3. Call sites: `findCallSites`

Four lookups run in order. Results are deduplicated by file and line, so the first one to find a line decides its kind.

| Order | Lookup | Kind |
|---|---|---|
| 1 | Incoming calls from the call hierarchy | `call` |
| 2 | References from the language server | `reference` |
| 3 | Go-to-definition from each occurrence of the name in other files, following up to 8 hops back to the function | `call` or `reference` |
| 4 | Text search for `name(` | `possible` |

Before these run, every JavaScript or TypeScript file that mentions the name is opened. Import, `require` and plain export-list lines are filtered from lookups 2 to 4. Lookup 4 is skipped for names under 4 characters and for `map`, `filter`, `get`, `set`, `run`, `init` and `handle`.

**Why lookup 3 exists:** in tests with TypeScript 6.0.3, references for functions exported as `module.exports = { name }` stayed within the defining file. This also happened when TypeScript ran without VS Code. ES module references worked across files in the extension host. Go-to-definition from the importing file led back to the function in the sample tested.

### 4. Context: `buildConnections`

**Caller windows** use verified sites only (`call` and `reference`):

- 8 lines on each side of the call, limited to the file.
- Overlapping or touching windows in one file are merged.
- At most 3 are kept: other files first, then windows containing `router.` or `app.`, then the rest. `omittedCallers` counts the merged windows left out.

**Callees** come from the call hierarchy's outgoing calls and are deduplicated by name and file:

| Callee | Signature shown |
|---|---|
| Workspace function | Read up to the `)` closing the parameter list, across lines if needed, plus a directly following `=>`. Limited to 160 characters |
| Workspace class | Declaration line, limited to 120 characters |
| External | The calling line, limited to 120 characters |

The call hierarchy omitted method calls on untyped objects, such as `db.query()` and `res.json()`. So a `something.method()` call with no known definition is also listed as external.

**Possible callers** are returned separately in `possibleCallers`. They never appear in windows and are never meant to reach the model.

### 5. Cards: `resolveCardTargets` and `buildCards`

- **Targets:** an inline callback is merged into its enclosing function, so the function gets one set of cards. A framework entry point, or a callback with no enclosing function, stands alone.
- **Code:** the current function with removed lines inserted. Top-level code shows the changed lines with 3 lines of context, and gets only an `inside` card with no callers or callees.
- **Allowed lines:** each card records which file lines a future finding may cite. `nfrLines` is empty for now.
- **Duplicate ids:** the start line is appended.

### 6. Change facts: `computeChangeFacts`

The old and new versions of a function are parsed with the TypeScript compiler API. Up to 8 facts are reported:

- new function
- renamed or replaced function
- changed parameters
- became async, or stopped being async
- new `null` or `undefined` return path
- new `catch` block that swallows the error
- fields gained or lost in returned object literals (not compared when spread is used)
- new `throw`

`none detected` does **not** mean that behaviour is unchanged. It is also shown for top-level code, which is not analysed, and when a version cannot be parsed.

## Engineering decisions

| Decision | Reason | Trade-off |
|---|---|---|
| Review with a local model (planned) | Review runs on the developer's machine | The model has to run on that machine |
| One hop of callers and callees | Keeps each model input small while showing direct connections | Indirect effects are not visible |
| Use VS Code's language support | Reuses the editor's symbol and reference data without adding dependencies | Results depend on the language server, and CommonJS needed a fallback |
| Separate verified from possible callers | Unverified guesses must not become model evidence | The developer has to check possible calls manually |
| Prefer extra leads over silence for `possible` | Verified lookups missed some real calls | False positives |
| Compute facts in code, and let the model judge (planned) | Facts that code can derive should not depend on a model | More logic to maintain |
| Findings quote code and cite an allowed line (types defined) | Lets a verifier reject findings that do not match the real file | Verifier still to be built |
| Cap windows at 3, with 8 lines of context | Bounds input size | Some callers are left out, and the count is reported |
| Run git with `execFile` and no shell | Avoids shell quoting problems | Requires git on `PATH` |
| Fix git settings on the command line | User settings for color, external diff and path prefixes cannot break parsing | Longer command |
| Plain `tsc`, no bundler, with `typescript` as the only runtime dependency | Change facts come from a real parser, and the build stays simple | Caller and import filtering still use regular expressions |

## Known limitations

**Do not treat the caller or callee lists as complete.**

### Callers

- Calls through a package-root import such as `require("../src")` were not verified in testing. They appeared only as `possible`. The cause is unknown.
- Text matches include comments, strings, function declarations and unrelated functions with the same name.
- A multi-line import or export that the filters do not recognise could be reported as a use.
- Module-level calls inside some callbacks can be labelled `(top level)`.
- The file search and definition checks repeat for every changed function, which may be slow on large projects.

### Callees

- Signatures for external calls are whole lines, so two calls on one line show the same text twice.
- An external signature can be misleading. For a default value such as `globalThis.fetch`, it shows the function's declaration line.
- Unresolved plain calls such as `helper()` can be missing. The untyped fallback covers only `something.method()` calls.

- A function's own declaration line can be listed as an external callee. So can a local line such as `const data = await res.json();`.

### Cards

- Large functions are included whole. In a run on a real project, one card was about 1,000 tokens, and the same function code appeared in both its `contract` and `inside` cards.
- A nested function such as a local arrow can get its own cards in addition to those of its enclosing function.

### Changes and functions

- For removal-only hunks, the line number is git's value, the line **before** the removed block. It is `0` for removals at the top of a file.
- Deleting code next to a function can list that function too.
- Deleted files are ignored.
- A multi-line variable containing `=>`, such as the result of `items.map(x => x)`, is treated as a function.
- The `(top level)` range runs from the first to the last outside line, so it can overlap functions. Use `changedLines` for exact lines.
- If no symbols are returned after the retry, a file's changes all appear as `(top level)`, without a warning.

### Scope

- Only JavaScript and TypeScript files are analysed.
- Save before running: git reads files on disk, while VS Code may hold unsaved edits.
- Only the first folder in a multi-root workspace is read.
- When the workspace is a subfolder of a repository, changes outside it are ignored.
- Binary files, empty untracked files, untracked symlinks and untracked nested repositories are skipped.

## Development

### Project layout

```
src/
  extension.ts    command registration and output
  git.ts          diff and untracked files -> DiffHunk[]
  functions.ts    DiffHunk[] -> ChangedFunction[]
  callers.ts      ChangedFunction -> CallSite[]
  connections.ts  CallSite[] -> Connections
  facts.ts        old and new function text -> change facts
  cards.ts        ChangedFunction and Connections -> Card[]
  types.ts        shared data contracts
```

| Command | Purpose |
|---|---|
| `npm run compile` | Build to `out/` |
| `npm run watch` | Rebuild on change |
| `npm run lint` | Run ESLint |
| `npm test` | Compile, lint and run the VS Code test runner |

Keep secrets in `.env`. It is excluded by `.gitignore` and `.vscodeignore`. The current code does not use any keys.

### Testing so far

- `npm run compile` passes.
- On 2026-11-29, the command completed on uncommitted changes in a CommonJS LLM gateway project and printed cards. It skipped 15 changed entries in test files. Phase times: diff 2.1 s, functions 8.8 s, callers 14.4 s, connections 0.9 s, cards 0.1 s. The accuracy of every caller, callee and fact was not checked.
- Earlier pipeline behaviour (up to caller windows and callees) was checked manually on temporary repositories: an Express-style sample, a five-caller sample for the window limit, and a copy of a real CommonJS project.
- Caller and callee checks ran the compiled command in an isolated VS Code extension host. Its output was captured through a substitute output channel.
- Priority between different kinds of caller window has not been tested.
- These checks are **not** saved as automated tests. `npm run lint` and `npm test` were not part of them.

### Metrics

From one run on 2026-11-29 against uncommitted changes in a CommonJS LLM gateway project. These figures are a single sample, not a benchmark. They measure size and speed, not accuracy.

| Coverage | Value |
|---|---|
| Source files with listed changes | 5 |
| Changed entries listed | 14 |
| Changed entries skipped in test files | 15 |
| Verified call sites in the per-function results | 5 (4 `called from`, 1 `used at`) |
| `possible` call sites in the per-function results | 7 |
| Caller windows in the per-function results | 4 shown, 0 omitted |

The call site and window counts leave out lookups made only while building cards, such as those for the nested function `g`.

| Cards | Count | Estimated tokens |
|---|---|---|
| `contract` | 4 | 2,619 |
| `inside` | 10 | 3,648 |
| **Total** | **14** | **6,267** |

Cards ranged from about 105 to 1,021 tokens, with a mean of about 448. Estimates are characters divided by 4, not a model tokenizer's count.

| Phase | Time | Share |
|---|---|---|
| Caller lookup | 14,351 ms | 54.6% |
| Function mapping | 8,762 ms | 33.4% |
| Diff | 2,141 ms | 8.2% |
| Connections | 871 ms | 3.3% |
| Cards | 143 ms | 0.5% |
| **Sum of phases** | **26,268 ms** | **100%** |

Precision, recall and the accuracy of change facts have not been measured.

### Next steps

1. Send each card to a local Qwen model through Ollama.
2. Fill in `nfrLines`.
3. Verify each finding's quoted code and line number before showing it.
4. Turn the manual checks into automated tests.
