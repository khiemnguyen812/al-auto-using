# Changelog

## 0.3.0

- On save is much faster. On a copy of a real project (301 AL files, 6 AL extensions installed) the usings were in the saved
  file 0.1 to 0.4 seconds after `Ctrl+S`. Version 0.2.0 mostly needed 2.3 to 3.7 seconds there, a large part of it waiting for
  errors that AL does not report after a save. The first save right after AL has loaded the project can still take over a second.
- On save writes the usings in the same save, instead of saving the file a second time.
- A name that you type right before `Ctrl+S` gets its using too. The extension no longer waits until AL reports the error.
- When you go on typing right after `Ctrl+S`, the file is not saved a second time. The usings are then only in the editor.
- When VS Code drops the save because you press a key while it formats the file, the file is saved again once you stop typing.
- With `files.autoSave` set to `afterDelay`, usings are added when you have stopped typing for 1.5 seconds.
- On save asks the AL server directly. VS Code asks every installed extension for quick fixes, which took up to 10 times
  longer next to other AL extensions.
- When many usings are missing, for example after a paste, on save asks AL once for all objects of a type instead of name by
  name.

## 0.2.0

- Handles `AL0118` (`Database::Customer`, `Codeunit::"Sales-Post"`, event subscribers) and `AL0247` (`extends Customer`)
  next to `AL0185`. Before this, a codeunit with only event subscribers or a table extension got no `using`.
- An undeclared variable is reported with the same `AL0118` message as a missing `using`. The extension tells them apart by
  asking the AL language server, and no longer reuses an answer from one kind of code for another.
- A file that cannot be read or written no longer stops the run. It is reported and the other files are still fixed.
- On save does nothing and writes nothing to the output channel when no `using` is missing.
- Settings can be set per folder in a multi-root workspace.
- A save during a running command is no longer dropped. It waits for the command.

## 0.1.1

- On save: the file is saved again right after the usings are added, not after the extra check pass. When the compiler has
  already reported the error (the usual case, AL compiles while you type) it takes about 3 seconds from `Ctrl+S`.
- On save: a save made while the extension is still working is no longer dropped. It is looked at again afterwards.

## 0.1.0

First version.

- Commands to add every missing `using` in the active file, active folder, active project and workspace.
- Explorer context menu on `.al` files and folders (multi-select works).
- An extra Quick Fix, "Add all missing usings in this file", next to the AL language server's own `Add 'using X;'`.
- Optional `alAutoUsing.addOnSave`.
- Names that exist in several namespaces are never guessed: a single file asks, folder/project/workspace/save skip them and list them in the output channel.