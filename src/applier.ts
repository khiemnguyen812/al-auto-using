import * as vscode from 'vscode';
import { applyInsertions, planInsertions } from './usings';
import { isOpenInTab } from './vscodeUtil';

export interface ApplyResult {
  added: string[];
  /** `editor`: edited the open document and left it unsaved. `disk`: wrote the file directly. */
  via: 'editor' | 'disk' | 'none';
  error?: string;
}

const BOM = [0xef, 0xbb, 0xbf];

/**
 * Adds the usings to one file.
 *
 * A file with an editor tab (or unsaved changes) is edited through the editor and left unsaved, so
 * the change can be undone. Any other file is written straight to disk. It is deliberately not
 * saved through the editor: that would trigger format-on-save and any "reorganize on save"
 * extension for every file in a project-wide run.
 */
export async function applyNamespaces(uri: vscode.Uri, namespaces: readonly string[]): Promise<ApplyResult> {
  const key = uri.toString();
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);

  if (open && (open.isDirty || isOpenInTab(uri))) {
    const plan = planInsertions(open.getText(), namespaces);
    if (plan.insertions.length === 0) return { added: [], via: 'none' };
    const edit = new vscode.WorkspaceEdit();
    for (const insertion of plan.insertions) {
      edit.insert(uri, new vscode.Position(insertion.line, insertion.character), insertion.text);
    }
    const applied = await vscode.workspace.applyEdit(edit);
    return applied ? { added: plan.added, via: 'editor' } : { added: [], via: 'none', error: 'VS Code rejected the edit' };
  }

  const bytes = await vscode.workspace.fs.readFile(uri);
  const hasBom = bytes.length >= 3 && BOM.every((b, i) => bytes[i] === b);
  const text = new TextDecoder('utf-8').decode(hasBom ? bytes.subarray(3) : bytes);
  if (text.includes('�')) {
    return { added: [], via: 'none', error: 'file is not valid UTF-8, left untouched' };
  }

  const plan = planInsertions(text, namespaces);
  if (plan.insertions.length === 0) return { added: [], via: 'none' };

  const body = new TextEncoder().encode(applyInsertions(text, plan.insertions));
  const output = new Uint8Array((hasBom ? BOM.length : 0) + body.length);
  if (hasBom) output.set(BOM, 0);
  output.set(body, hasBom ? BOM.length : 0);
  await vscode.workspace.fs.writeFile(uri, output);
  // The AL language server does not refresh its errors for a file that only changed on disk (measured: the old
  // error was still reported three minutes later). Loading the document makes VS Code send it the new text.
  // No editor tab is opened, and VS Code drops the document again on its own.
  try {
    await vscode.workspace.openTextDocument(uri);
  } catch {
    // The file is written. If it cannot be loaded, the server catches up the next time the project compiles.
  }
  return { added: plan.added, via: 'disk' };
}
