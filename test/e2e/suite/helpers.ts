import * as path from 'node:path';
import * as vscode from 'vscode';

export const workDir = process.env.E2E_WORKSPACE ?? '';
export const outDir = process.env.E2E_OUT_DIR ?? '';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function uriOf(relative: string): vscode.Uri {
  return vscode.Uri.file(path.join(workDir, ...relative.split('/')));
}

/** Polls until `probe` returns something other than undefined/null/false. */
export async function waitFor<T>(
  what: string,
  probe: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs: number,
  intervalMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** Opens Case.table.al in an editor and waits until the AL language server has reported on the project. */
export async function openProjectAndWaitForAl(): Promise<void> {
  const caseUri = uriOf('src/Tables/Case.table.al');
  const doc = await vscode.workspace.openTextDocument(caseUri);
  await vscode.window.showTextDocument(doc);
  await waitFor(
    'the first AL diagnostics',
    () => (vscode.languages.getDiagnostics(caseUri).length > 0 ? true : undefined),
    6 * 60_000,
  );
  await sleep(10_000); // the compiler publishes the other files shortly after
}

export function codeOf(diagnostic: vscode.Diagnostic): string | undefined {
  const code = diagnostic.code;
  if (code === undefined) return undefined;
  return String(typeof code === 'object' ? code.value : code);
}

export function problems(uri: vscode.Uri, code?: string): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(uri).filter((d) => !code || codeOf(d) === code);
}
