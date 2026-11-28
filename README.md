# GateKeeper

A VS Code extension for local review of changed code **and the code connected to it**.

A diff shows what changed, but not what depends on it. GateKeeper finds the changed functions, who calls them and what they call, so a reviewer can judge a change in context.

> **Status: in development.** The context pipeline works: diff, changed functions, callers and callees. GateKeeper does **not review code yet**. It makes no model calls, and its own code makes no network requests.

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
    D -->|Connections| E[Output channel]
    D -.->|planned| F[Card builder]
    F -.->|Card| G[Local Qwen model through Ollama]
    G -.->|Finding| H[Verify and show findings]
```

| Stage | Module | Status |
|---|---|---|
| Read changed line ranges | [src/git.ts](src/git.ts) | Implemented |
| Map changes to functions | [src/functions.ts](src/functions.ts) | Implemented |
| Find call sites | [src/callers.ts](src/callers.ts) | Implemented, [with gaps](#known-limitations) |
| Build caller windows and callee list | [src/connections.ts](src/connections.ts) | Implemented, [with gaps](#known-limitations) |
| Run the command and print results | [src/extension.ts](src/extension.ts) | Implemented |
| Build cards | | Not started (types defined) |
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

Open `gatekeeper-demo` in the Extension Development Host and run the command. Apart from the time, folder path and duration, the output should look like this:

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
- **Output:** `DiffHunk[]`, with current-file line numbers for added lines and a count of removed lines.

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
| Plain `tsc`, no bundler or runtime dependencies | Simple build with a small dependency surface | Some parsing is done with regular expressions |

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
- Pipeline behaviour was checked manually on temporary repositories: an Express-style sample, a five-caller sample for the window limit, and a copy of a real CommonJS project.
- Caller and callee checks ran the compiled command in an isolated VS Code extension host. Its output was captured through a substitute output channel.
- Priority between different kinds of caller window has not been tested.
- These checks are **not** saved as automated tests. `npm run lint` and `npm test` were not part of them.

### Next steps

1. Build cards from `ChangedFunction` and `Connections`, including change facts and the lines a finding may cite.
2. Send each card to a local Qwen model through Ollama.
3. Verify each finding's quoted code and line number before showing it.
4. Turn the manual checks into automated tests.
