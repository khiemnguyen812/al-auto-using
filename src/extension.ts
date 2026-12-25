import * as vscode from 'vscode';
import { FIX_ALL_TITLE } from './alDiagnostics';
import { settings } from './config';
import { Report } from './report';
import { Runner, type AmbiguityPolicy, type RunResult } from './runner';
import { dedupe, findAlFilesIn, findAlFilesInWorkspace, ProjectRoots, projectRootFor } from './scopes';
import { looksLikeMissingUsing, waitForDiagnosticsSettled } from './vscodeUtil';

const FIX_FILE_COMMAND = 'alAutoUsing.addInActiveFile';

/** Adds one quick fix next to the server's own `Add 'using X;'`, for the whole file. */
class FixAllCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const codes = settings.diagnosticCodes(document.uri);
    const diagnostics = context.diagnostics.filter((d) => looksLikeMissingUsing(document, d, codes));
    if (diagnostics.length === 0) return [];
    const action = new vscode.CodeAction(FIX_ALL_TITLE, vscode.CodeActionKind.QuickFix);
    action.diagnostics = diagnostics;
    action.command = { command: FIX_FILE_COMMAND, title: FIX_ALL_TITLE, arguments: [document.uri] };
    return [action];
  }
}

function summarize(result: RunResult): string {
  const parts: string[] = [];
  if (result.usingsAdded > 0) {
    parts.push(`Added ${result.usingsAdded} using statement(s) in ${result.filesChanged} file(s).`);
    if (result.leftUnsaved > 0) parts.push('Files open in an editor are not saved yet.');
  } else if (result.ambiguous === 0 && result.failed === 0) {
    parts.push('No missing usings found. If you expected some, let the AL compiler finish (see Problems) and run again.');
  } else {
    parts.push('Nothing was added.');
  }
  if (result.ambiguous > 0) parts.push(`${result.ambiguous} name(s) exist in several namespaces and were skipped.`);
  if (result.failed > 0) parts.push(`${result.failed} file(s) could not be read or written.`);
  if (result.cancelled) parts.push('Cancelled.');
  return parts.join(' ');
}

export function activate(context: vscode.ExtensionContext): void {
  const report = new Report();
  const projectRoots = new ProjectRoots();
  const runner = new Runner(report, projectRoots);
  /** True while a command is running. Commands do not overlap; saves wait in the runner's queue. */
  let busy = false;
  /** Files whose on-save cycle is running right now. */
  const inFlightSaves = new Set<string>();
  /** Files the user saved again while their cycle was running: look at them once more afterwards. */
  const saveAgain = new Set<string>();
  /** Files we are saving ourselves. Their save event must not start another cycle. */
  const selfSaves = new Set<string>();

  context.subscriptions.push(report, projectRoots);

  /**
   * One on-save cycle: add the missing usings, save the file right away, and repeat while the compiler
   * keeps revealing more. Saving after each pass means the file is never left unsaved while we wait.
   * It writes to the output channel only when it has something to say.
   */
  async function addUsingsAfterSave(doc: vscode.TextDocument, key: string): Promise<void> {
    const cts = new vscode.CancellationTokenSource();
    const codes = settings.diagnosticCodes(doc.uri);
    const hasCandidates = (): boolean => vscode.languages.getDiagnostics(doc.uri).some((d) => looksLikeMissingUsing(doc, d, codes));
    let announced = false;
    const log = (line: string): void => {
      if (!announced) {
        report.begin(`on save: ${vscode.workspace.asRelativePath(doc.uri)}`);
        announced = true;
      }
      report.line(line);
    };

    try {
      let added = 0;
      const passes = settings.maxPasses(doc.uri);
      for (let pass = 1; pass <= passes; pass++) {
        // AL compiles while you type, so the error is usually reported already and a short wait is enough.
        // If it is not, give the compiler time to report the file we just saved.
        const reported = pass === 1 && hasCandidates();
        await waitForDiagnosticsSettled([doc.uri], { firstChangeMs: reported ? 1_500 : 6_000, quietMs: 1_000, hardMs: 30_000 });

        // The usual save: nothing is missing. Do no work and stay silent.
        if (doc.isClosed || !hasCandidates()) break;
        const result = await runner.run({
          uris: [doc.uri],
          ambiguity: 'skip',
          maxPasses: 1,
          token: cts.token,
          objectReferencesOnly: true,
          quietUnresolved: true,
          log,
        });
        if (result.usingsAdded === 0) break;
        added += result.usingsAdded;
        if (doc.isDirty) {
          selfSaves.add(key);
          try {
            await doc.save();
          } finally {
            selfSaves.delete(key);
          }
        }
      }
      if (added > 0) {
        vscode.window.setStatusBarMessage(`AL Auto Using: added ${added} using(s) to ${vscode.workspace.asRelativePath(doc.uri)}`, 5_000);
      }
    } catch (error) {
      log(`  ! on save failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      cts.dispose();
    }
  }

  /** Runs the fix with a cancellable progress notification and shows a summary. */
  async function execute(
    title: string,
    collect: () => Promise<vscode.Uri[]>,
    ambiguity: AmbiguityPolicy,
    scope: vscode.Uri | undefined,
  ): Promise<RunResult | undefined> {
    if (busy) {
      void vscode.window.showWarningMessage('AL Auto Using is already running.');
      return undefined;
    }
    busy = true;
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `AL Auto Using: ${title}`, cancellable: true },
        async (progress, token) => {
          report.begin(title);
          progress.report({ message: 'Collecting files...' });
          const uris = await collect();
          report.line(`  ${uris.length} AL file(s) in scope`);
          return runner.run({
            uris,
            ambiguity,
            maxPasses: settings.maxPasses(scope),
            token,
            onProgress: (message) => progress.report({ message }),
          });
        },
      );
      const summary = summarize(result);
      report.line(`  ${summary}`);
      const showOutput = 'Show Output';
      const needsDetails = result.ambiguous > 0 || result.failed > 0;
      // Not awaited: the command finishes when the work finishes, not when the notification is dismissed.
      void vscode.window.showInformationMessage(summary, ...(needsDetails ? [showOutput] : [])).then((choice) => {
        if (choice === showOutput) report.show();
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report.line(`  ! ${message}`);
      void vscode.window.showErrorMessage(`AL Auto Using failed: ${message}`);
      return undefined;
    } finally {
      busy = false;
    }
  }

  function activeAlUri(arg?: unknown): vscode.Uri | undefined {
    const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showWarningMessage('Open an AL file first.');
      return undefined;
    }
    return uri;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(FIX_FILE_COMMAND, async (arg?: unknown) => {
      const uri = activeAlUri(arg);
      return uri ? execute('active file', async () => [uri], 'ask', uri) : undefined;
    }),

    vscode.commands.registerCommand('alAutoUsing.addInActiveFolder', async (arg?: unknown) => {
      const uri = activeAlUri(arg);
      if (!uri) return undefined;
      const folder = vscode.Uri.joinPath(uri, '..');
      return execute('active folder', () => Promise.resolve(findAlFilesIn(folder)), settings.ambiguousInBatch(uri), uri);
    }),

    vscode.commands.registerCommand('alAutoUsing.addInActiveProject', async (arg?: unknown) => {
      const uri = activeAlUri(arg);
      if (!uri) return undefined;
      return execute(
        'active project',
        async () => {
          const root = projectRootFor(uri, await projectRoots.get());
          if (!root) throw new Error('No app.json found above this file.');
          return findAlFilesIn(root);
        },
        settings.ambiguousInBatch(uri),
        uri,
      );
    }),

    vscode.commands.registerCommand('alAutoUsing.addInWorkspace', async () => {
      return execute('workspace', () => Promise.resolve(findAlFilesInWorkspace()), settings.ambiguousInBatch(), undefined);
    }),

    // Explorer context menu: receives the clicked item and every selected item.
    vscode.commands.registerCommand('alAutoUsing.addInSelection', async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      const targets = selected?.length ? selected : clicked ? [clicked] : [];
      const first = targets[0];
      if (!first) return undefined;
      const single = targets.length === 1 && first.path.toLowerCase().endsWith('.al');
      return execute(
        single ? 'selected file' : 'selection',
        async () => {
          const files: vscode.Uri[] = [];
          for (const target of targets) {
            const stat = await vscode.workspace.fs.stat(target);
            if (stat.type & vscode.FileType.Directory) files.push(...(await findAlFilesIn(target)));
            else if (target.path.toLowerCase().endsWith('.al')) files.push(target);
          }
          return dedupe(files);
        },
        single ? 'ask' : settings.ambiguousInBatch(first),
        first,
      );
    }),

    vscode.languages.registerCodeActionsProvider({ language: 'al' }, new FixAllCodeActionProvider(), {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),

    // Optional: add missing usings when an AL file is saved. Never asks, never shows a dialog.
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (doc.languageId !== 'al') return;
      if (!settings.addOnSave(doc.uri)) return;

      const key = doc.uri.toString();
      if (selfSaves.delete(key)) return; // the save we triggered ourselves
      if (inFlightSaves.has(key)) {
        saveAgain.add(key); // never drop a save: look at the file again when the current cycle ends
        return;
      }

      inFlightSaves.add(key);
      try {
        do {
          saveAgain.delete(key);
          await addUsingsAfterSave(doc, key);
        } while (saveAgain.has(key));
      } finally {
        inFlightSaves.delete(key);
      }
    }),
  );
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
