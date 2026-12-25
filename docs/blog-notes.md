# Blog notes: adding missing `using` lines in AL

Measured on a throw-away project (Base Application 29.0.54011) with AL Language 18.1 and VS Code 1.146, driven by the
end-to-end tests in `test/e2e`. Numbers are from one machine. They show what happened, not what is guaranteed.

## The question

With namespaces on, forgetting a `using` gives `AL0185` (`Enum 'Barcode Symbology 2D' is missing`). The Quick Fix menu offers
`Add 'using System.Text;'` for one error at a time. Is there a way to fix a whole file, folder, project?

## What the AL language server actually does

1. **Diagnostics exist for every file in the project, open or not.** `source` is `AL`, `code` is an object
   `{ value: "AL0185", target: <docs uri> }`, not a plain string. Code that compares `diagnostic.code === 'AL0185'` never matches.
   Messages look like `Table 'Customer' is missing`, `Enum 'Barcode Symbology' is missing`.
2. **The Quick Fix menu hides the fix-all actions.** `vscode.executeCodeActionProvider` with kind `quickfix` returns
   `Add 'using System.Text;'` and `Fully qualify as '...'`. Asked without a kind it also returns
   `Add all missing using statements in document / project / workspace` (no kind, so the lightbulb hover never lists them).
   The titles come with a leading space.
3. **The built-in project fix works, but it guesses.** Running it (command `al/runCodeAction`, test
   `builtinFix.test.ts`):
   - added `using System.Text;` and `using Microsoft.Sales.Customer;` in the right files, including a file that was not open,
     and put a new using in sorted position next to an existing one;
   - for `Record "Customer Amount"`, a table that exists both in my app (`Fixture.One`) and in Base Application
     (`Microsoft.Sales.Customer`), it silently added `using Fixture.One;`;
   - left every touched file unsaved (dirty) in the editor, nothing on disk;
   - the command promise never resolved (still pending after 60 s), although the edits were applied within seconds.
4. **For a name that exists in two apps, the individual quick fixes list every namespace**: one
   `Add 'using Fixture.One;'` and one `Add 'using Microsoft.Sales.Customer;'`. So "two or more `Add 'using'` fixes" is a
   reliable way to detect an ambiguous name. The fix-all picks one of them without asking.
5. `vscode.executeCodeActionProvider` throws `Illegal argument` for a document that has no model yet. Call
   `workspace.openTextDocument` first (no editor tab needed).
6. **A file that only changes on disk keeps its old errors.** I wrote the fixed text of a file with `workspace.fs.writeFile`
   without ever loading the document. The file on disk had its `using`, and `AL0185` was still reported for it 180 seconds
   later. Files that were loaded with `workspace.openTextDocument` (still no editor tab) lost their errors within seconds.
   So after writing a file the extension loads the document, which makes VS Code send the new text to the server.
   Seen once, on AL 18.1; I did not look for the cause inside the server.

## A missing using is three different errors

Test `probe.test.ts` writes one file per reference form, all without the `using`, and records the code and whether the server
offers `Add 'using X;'`. 20 of 20 object references had the fix:

| Code | Message | Forms |
| --- | --- | --- |
| `AL0185` | `Table 'Customer' is missing` | `Record Customer`, `Interface "..."`, `Enum "..."`, `Codeunit "..."`, `Page "..."` as variable types; `SourceTable`; `TableRelation`; `tabledata Customer = R` and `codeunit "Sales-Post" = X` in a permission set; `implements "..."` |
| `AL0118` | `The name 'Customer' does not exist in the current context.` | `Database::Customer`, `Page::"Customer Card"`, `Codeunit::"Sales-Post"`, `Enum::"Barcode Symbology"::Code39`, `"Barcode Symbology"::Code39`, and `Codeunit::"Sales-Post"` inside `[EventSubscriber(...)]` |
| `AL0247` | `The target Table 'Customer' for the extension object is not found` | `tableextension ... extends Customer`, `pageextension ... extends "Customer Card"` |

So a tool that only looks at `AL0185` (my first version) does nothing for a codeunit that only has event subscribers, or for
a table extension. Both are everyday files.

`AL0118` has a trap. A variable nobody declared (`Customer.FindFirst();`) gives exactly the same message as
`Database::Customer`. The server tells them apart: it offered no using fix for the undeclared variable, in a file with or
without `using Microsoft.Sales.Customer;`. A cache keyed on the message alone would mix the two up, so the extension adds
the code around the name (`database::`, `codeunit::`, a following `::`, or nothing) to the key.

Side finding: with the using present but unused the compiler reports `AL0792` (`Unused using directive '...'`).

## A wrong turn worth telling

My first test project had two tables named `Fx Dup` in two namespaces of the SAME app. Two things followed:

- AL reports `AL0197` (an object of that type and name is already declared by the extension). Namespaces let two different
  apps reuse a name, not one app.
- With that setup the server offered only ONE `Add 'using'` fix. I concluded that the server hides the other candidates and
  built a lookup on the AL extension's `al_symbolsearch` language model tool (`vscode.lm.invokeTool`; it works from another
  extension, first call ~17 s, then ~40 ms, substring match so you filter to the exact name yourself).
  With a realistic setup (my table `Customer Amount` against Base Application's) the server lists both namespaces, and the
  lookup was not needed. I removed it. Lesson: build the fixture from a case that can happen in a real app before drawing
  conclusions from it.

## Adding on save took 3 seconds. Why, and what changed

Measured with VS Code 1.151 and AL 18.1 on a copy of a real project: 301 AL files, code analyzers on, format on save on, the
AL Language extension and five other AL extensions installed. From `Ctrl+S` to a saved file with the usings:

| | 0.2.0 | 0.3.0 |
| --- | --- | --- |
| The error was on screen | 1.3 to 3.7 s, the first time 6.1 s | 0.1 s |
| New names typed, saved at once | 2.3 to 3.4 s | 0.1 to 0.4 s |
| Using lines deleted, saved at once | 3.0 to 3.2 s | 0.2 to 0.3 s |
| Nothing is missing | 0.04 to 0.2 s | 0.02 to 0.1 s |

The first save right after AL has loaded the project is slower, because AL is still busy. With one new name the using was in
the editor after 0.5 to 0.9 seconds, and the file was saved after 0.6 to 1.1 seconds in 7 of 10 runs, and after 1.4 to 1.7
seconds in the other 3. The worst case I could think of is to open VS Code, delete all 6 to 9 usings of a file and save at
once. That took 1.0 to 1.5 seconds in most runs, and up to 2.8 seconds.

1. **A save makes AL report nothing.** An error appears 1.0 to 1.1 seconds after the last *edit*. Version 0.2.0 waited 1.5
   seconds for a report after the save, and then one more second for silence. That report never came. Most of the 3 seconds
   was this wait.
2. **AL answers before it reports.** `textDocument/codeAction` on `Record Customer` returns
   `Add 'using Microsoft.Sales.Customer;'` right after the key press, a second before `AL0185` is on screen. So there is no
   need to wait for the error, only for the answer (0.1 to 0.2 seconds).
3. **`vscode.executeCodeActionProvider` asks every extension.** For 7 names it took 2.0 to 3.3 seconds. The same 7 questions
   straight to the AL server took 0.3 seconds, with the same answers. The AL extension hands out its client
   (`extensions.getExtension('ms-dynamics-smb.al').exports.getLanguageClient()`). I found no documentation for it, so the
   extension falls back to the VS Code command, and a "canary" end-to-end test is there to notice.
4. **The edit can be part of the save.** `onWillSaveTextDocument` with `waitUntil(edits)`: one save instead of two. VS Code
   gives all listeners together 1.5 seconds, and ignores a listener that fails more than three times.
5. **The first question of a session is slow**: 1.2 to 1.7 seconds. Asking about a name that is fine does not help, asking for
   a list of suggestions does, because AL needs the same names for it. That leaves 0.5 to 1 second. The first formatting is
   slow too: 0.3 to 0.5 seconds instead of 0.05. So the extension asks for both once per project when you open a file, and
   tries again as long as AL is still loading the project.
6. **The server answers one question at a time.** Four names took 650 ms one after the other and 620 ms when asked together.
   So the extension asks one by one, which leaves room for completion and formatting in between. It never cancels a
   question: the one time I tried that, the server stopped answering.
7. **"No fix" in one place does not mean "no fix".** The server offers nothing for a name in inactive code (`#if`), or where a
   variable has the name of an enum. The same name can be missing a few lines further down. So the extension asks at up to
   five places. A place where nothing is wrong takes about a millisecond.
8. **An answer is only good for the lines it was asked for.** `Record "Sales Header` has no fix until the closing quote is
   there. A variable that is declared later takes the fix away again. The extension keeps an answer while the lines with that
   name in them stay the same. An edit while the server is busy does no harm: it answers for the text as it was when the
   question was sent.
9. **A key press during format on save makes VS Code drop the save.** The formatter gives up when the text changes, and VS Code
   takes that for a cancelled save: nothing is written, and there is no message. The AL extension turns format on save on for
   AL files. A normal save is done in 25 to 70 ms, so nobody types that fast, but a save that waits for an extension gives
   you the time. So when the text changes while the save waits, the extension stops asking and lets the save go on right after
   a key press, when the pause until the next one is the longest. If the save is dropped all the same, the extension saves the
   file again once you stop typing.
10. **Waiting longer can make the save faster.** At first a save waited 0.7 seconds at most. On the first save of a session
    the answer came after 0.9 seconds, and the file was saved twice, the second time after 1.4 to 1.5 seconds. AL cannot format
    the file before it has answered, so the short wait had won nothing. With a limit of 1 second the same case is one save after
    1.1 seconds.
11. **One list can replace many questions.** A name that is fine takes the server a millisecond, a missing one 0.1 seconds, and
    0.3 to 1 second when the server has just started. But the list of suggestions after `Record ` has every table, each with
    the `using` that this file needs for it: 1888 tables in 0.15 to 0.4 seconds. For 650 objects of all types the list and the
    single questions gave the same answer. So when a name is missing and more of the same type are waiting, the extension asks
    for the list once.
12. **Usings that are deleted are often not needed any more.** At first the extension asked for the lists right after every
    deletion. When nothing in the file needed those usings, that held up the save for 0.5 to 1.7 seconds for nothing. Now it
    looks for one missing name first.

## What the extension does with this

- Reads the namespaces from the server's own `Add 'using X;'` titles. More than one for the same error means ambiguous: a
  single file asks, batch runs skip and list it, saving never asks.
- Inserts the `using` lines itself, once per file, so several fixes in one file cannot overlap.
- Open file: edited in the editor, left unsaved (undo works). Closed file: written to disk, UTF-8 BOM kept. It does not
  save through the editor, because that would run format-on-save and any reorganize-on-save extension on every file.

## What I would do

Use the built-in `Add all missing using statements in project` when you are sure no name exists in two namespaces. Use this
extension when you want a folder scope, an Explorer menu, a safe answer for duplicates, or saving to add the using for you.

## Limits

- `AL0185`, `AL0118` and `AL0247` were verified for the forms in the table above. Reports, queries, xmlports and
  enum extensions were not probed.
- The commands were only measured on the fixture, which has about ten files. Adding on save was measured on 301 files.
- The fix titles are read as text (`Add 'using X;'`). A different AL version that changes them would break the lookup; the
  "canary" end-to-end test is there to notice.
- Timings and the unresolved `al/runCodeAction` promise were seen on AL 18.1 only.
