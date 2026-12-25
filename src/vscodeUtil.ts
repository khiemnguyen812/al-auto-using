import * as vscode from 'vscode';
import { isSelfDescribing, matchesCode, referenceContext } from './alDiagnostics';

/** The source around a diagnostic, see `referenceContext`. Empty when the range no longer fits the document. */
export function contextOf(doc: vscode.TextDocument, range: vscode.Range): string {
  if (range.end.line >= doc.lineCount) return '';
  const before = doc.lineAt(range.start.line).text.slice(0, range.start.character);
  const after = doc.lineAt(range.end.line).text.slice(range.end.character);
  return referenceContext(before, after);
}

/**
 * A cheap guess, without asking the AL server, whether a diagnostic can be a missing using:
 * its code is one we handle, and it either names the missing object or sits next to `::`.
 */
export function looksLikeMissingUsing(doc: vscode.TextDocument, diagnostic: vscode.Diagnostic, codes: readonly string[]): boolean {
  if (!matchesCode(diagnostic.code, codes)) return false;
  return isSelfDescribing(diagnostic.code) || contextOf(doc, diagnostic.range) !== '';
}

/** True when the file has an editor tab (visible or not). Documents loaded only in memory do not count. */
export function isOpenInTab(uri: vscode.Uri): boolean {
  const key = uri.toString();
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key),
  );
}

export interface SettleOptions {
  /** If no diagnostics event arrives within this time, assume nothing changed and continue. */
  firstChangeMs: number;
  /** Continue once no event has arrived for this long. */
  quietMs: number;
  /** Give up waiting after this long. */
  hardMs: number;
}

/**
 * Waits until the AL compiler has republished diagnostics for the given files and gone quiet.
 * The language server recompiles asynchronously, so there is no "finished" event to wait for.
 */
export function waitForDiagnosticsSettled(
  uris: readonly vscode.Uri[],
  options: SettleOptions,
  token?: vscode.CancellationToken,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const keys = new Set(uris.map((u) => u.toString()));
    const disposables: vscode.Disposable[] = [];
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let sawChange = false;
    let finished = false;

    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (quietTimer) clearTimeout(quietTimer);
      clearTimeout(firstTimer);
      clearTimeout(hardTimer);
      disposables.forEach((d) => d.dispose());
      resolve();
    };
    const armQuiet = (): void => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, options.quietMs);
    };

    const firstTimer = setTimeout(() => {
      if (!sawChange) armQuiet();
    }, options.firstChangeMs);
    const hardTimer = setTimeout(finish, options.hardMs);

    disposables.push(
      vscode.languages.onDidChangeDiagnostics((e) => {
        if (e.uris.some((u) => keys.has(u.toString()))) {
          sawChange = true;
          armQuiet();
        }
      }),
    );
    if (token) disposables.push(token.onCancellationRequested(finish));
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
