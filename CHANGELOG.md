# Changelog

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