# AL Add Usings

In an AL project that uses namespaces, every object from another namespace needs a `using`. Forget it and the compiler
reports errors such as `Enum 'Barcode Symbology 2D' is missing`, and the Quick Fix menu offers **Add 'using System.Text;'**,
one error at a time.

AL Auto Using adds all the missing `using` lines in one go, for a file, a folder, a project or the whole workspace, or
every time you save.

## How to use it

| Where | What it does |
| --- | --- |
| Command Palette → **AL Auto Using: Add Missing Usings in Active File** | The file you are editing |
| … **in Active Folder** | The folder of the active file, including subfolders |
| … **in Active Project** | The AL project (the nearest `app.json`) that contains the active file |
| … **in Workspace** | Every AL project in the open workspace |
| Right click an `.al` file or a folder in the Explorer → **Add Missing AL Usings** | The selected files and folders |
| Quick Fix (light bulb) on a missing-name error → **Add all missing usings in this file** | The current file |
| Setting `alAutoUsing.addOnSave` | Every time you save an AL file (`Ctrl+S`): the missing usings are written in that same save, usually in less than a second |

## Which errors it fixes

A missing `using` shows up as three different compiler errors. The extension handles all three:

| Code | Message | Where you see it |
| --- | --- | --- |
| `AL0185` | `Table 'Customer' is missing` | Variable and parameter types, `SourceTable`, `TableRelation`, permission sets, `implements` |
| `AL0118` | `The name 'Customer' does not exist in the current context` | `Database::Customer`, `Page::"Customer Card"`, `Codeunit::"Sales-Post"`, also inside `[EventSubscriber(...)]`, and `"Barcode Symbology"::Code39` |
| `AL0247` | `The target Table 'Customer' for the extension object is not found` | `tableextension ... extends Customer`, `pageextension ... extends "Customer Card"` |

`AL0118` is also what you get for a variable you forgot to declare. That is not a missing `using`, the AL language server
offers no fix for it, and the extension leaves it alone.

## How it compares with what AL already has

The AL Language extension has its own **Add all missing using statements in document / project / workspace**. It is not in the
list that opens from the error hover; look for it under the light bulb or `Ctrl+.`. It is a good choice when no name exists in
two namespaces. Measured with AL 18.1:

- When a name is defined in several namespaces (for example your own table with the name of a Base Application table), the
  built-in fix silently picks one. This extension asks you, or skips the name and lists it.
- The built-in fix leaves every changed file unsaved in the editor. This extension edits a file open in an editor the same way
  (so undo works) but writes files that are not open straight to disk.
- This extension adds a folder scope, an Explorer menu for files and folders, and adding on save.

## How it works

The extension does not keep its own symbol index. For each error it asks the AL language server for its own
`Add 'using X;'` quick fix and reads the namespace from it, so the result matches what the compiler thinks. When a name exists
in several namespaces the server lists one quick fix for each, which is how the extension knows the name is ambiguous. Then it
inserts the `using` lines itself, in one pass per file, because applying several of the server's edits to the same file would
overlap.

- If your `using` list is sorted, the new lines go to their sorted place. Otherwise they are appended after the last `using`.
  Existing lines are never moved.
- A file open in an editor is edited in the editor and left unsaved, so you can undo it. A file that is not open is written
  straight to disk (UTF-8 BOM and line endings are kept). It is deliberately not "saved" through VS Code, because that would
  run format-on-save and any reorganize-on-save extension on every file.
- Fixing one missing `using` can reveal the next, so the extension waits for the compiler and repeats, up to
  `alAutoUsing.maxPasses` times.
- A name that exists in several namespaces is never guessed. A single file asks you with a picker; folder, project, workspace
  and on-save runs skip it and list it in the **AL Auto Using** output channel (set `alAutoUsing.ambiguousInBatch` to `ask`
  to be asked instead).
- A file that cannot be read or written (read-only, not UTF-8) is reported and skipped; the rest of the run continues.

### On save

AL reports an error about a second after the last key press, and saving a file does not make it report anything new. So with
`alAutoUsing.addOnSave` the extension does not wait for errors. It asks the AL server about a name when you stop typing for a
moment, and about what is still open when you press `Ctrl+S`.

- The save waits up to a second for the last answers, and the usings are written in that same save.
- If AL needs more time, the file is saved first. The usings follow when the answer is there, and the file is saved a second
  time. This can happen while AL is still loading the project.
- If you go on typing right after `Ctrl+S`, the usings are added in the editor, but the file is not saved a second time. They
  are written with your next save.
- VS Code drops a save without a message when you press a key while it formats the file. If that happens to a save that had to
  wait for the usings, the extension saves the file again when you have not typed for a second.
- With `"files.autoSave": "afterDelay"` the usings are added when you have not typed for 1.5 seconds after an automatic save,
  so a name that you are still typing is left alone.

## Settings

All settings can be set per folder, so each AL project in a multi-root workspace can have its own values.

| Setting | Default | |
| --- | --- | --- |
| `alAutoUsing.addOnSave` | `false` | Add missing usings when an AL file is saved |
| `alAutoUsing.diagnosticCodes` | `["AL0185", "AL0118", "AL0247"]` | Compiler codes that can mean a missing `using` |
| `alAutoUsing.ambiguousInBatch` | `skip` | `skip` or `ask` for names found in several namespaces |
| `alAutoUsing.maxPasses` | `3` | How many times to repeat after the compiler catches up |
| `alAutoUsing.exclude` | `[]` | Extra globs to skip. `.alpackages`, `.altestrunner` and `.snapshots` are always skipped |

## Requirements and limits

- The AL Language extension (`ms-dynamics-smb.al`), with symbols downloaded so that the project compiles far enough for the
  language server to report errors. Tested with AL 18.1 (Business Central 2026 release wave 2).
- The namespaces are read from the text of the server's quick fix titles (`Add 'using X;'`). If a future AL version changes
  that wording the extension finds nothing to add.
- On save, an `AL0118` error is only looked at when it sits next to `::` (an object reference). The commands ask the AL
  server about every `AL0118`.
- If another extension renames or moves the file right after a save, usings that could not be part of that save are not
  added. Save once more.
- On save, the extension talks to the AL server through the AL Language extension. That is not a documented interface. If it
  is ever gone, the extension uses VS Code's quick fixes instead: the same answers, but slower when you have more AL
  extensions installed, because VS Code asks all of them.
- Not measured on very large projects yet. A project-wide run asks the server once per missing object, not once per file,
  and can be cancelled.

## Development

```bash
npm install
npm run build          # bundle to dist/
npm run test:unit      # logic that does not need VS Code
npm run typecheck
```

Press F5 to start an Extension Development Host. The end-to-end tests start a separate VS Code with a throw-away profile and
the real AL language server, so they need your installed AL extension and the AL symbol packages:

```bash
set AL_SYMBOLS_PATH=C:\path\to\folder\with\Microsoft_*.app
npm run test:e2e
```

## License

MIT
