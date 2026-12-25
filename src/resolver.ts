import * as vscode from 'vscode';
import { FIX_ALL_TITLE, namespaceFromActionTitle, normalizeCode, unique } from './alDiagnostics';
import { delay } from './vscodeUtil';

const ATTEMPTS = 4;
const RETRY_DELAY_MS = 500;

/**
 * Asks the AL language server which namespaces could fix a diagnostic.
 *
 * It reads the titles of the server's own `Add 'using X;'` quick fixes, so the answer always agrees with the
 * compiler. When a name exists in two apps the server lists one quick fix per namespace, so more than one
 * candidate means the name is ambiguous.
 *
 * Answers are cached for one run. The caller passes a scope (project, plus the source context for messages
 * that do not say what is missing), so a project-wide run asks the server once per missing object, not once
 * per file.
 */
export class UsingResolver {
  private readonly cache = new Map<string, string[]>();

  async candidates(uri: vscode.Uri, diagnostic: vscode.Diagnostic, scope: string): Promise<string[]> {
    const key = `${scope}|${normalizeCode(diagnostic.code) ?? ''}|${diagnostic.message}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    // The code action command only works for a document that has a model. No editor tab is needed.
    await vscode.workspace.openTextDocument(uri);
    const candidates = (await this.fromServer(uri, diagnostic)).sort((a, b) => a.localeCompare(b));
    this.cache.set(key, candidates);
    return candidates;
  }

  private async fromServer(uri: vscode.Uri, diagnostic: vscode.Diagnostic): Promise<string[]> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const actions =
        (await vscode.commands.executeCommand<(vscode.Command | vscode.CodeAction)[] | undefined>(
          'vscode.executeCodeActionProvider',
          uri,
          diagnostic.range,
          vscode.CodeActionKind.QuickFix.value,
        )) ?? [];
      const others = actions.filter((a) => a.title !== FIX_ALL_TITLE);
      const namespaces = unique(others.map((a) => namespaceFromActionTitle(a.title)).filter((n): n is string => !!n));
      if (namespaces.length > 0) return namespaces;
      // Some provider did answer, there is just no using fix for this message.
      if (others.length > 0) return [];
      // Nothing came back at all: the server may not have seen the document yet.
      await delay(RETRY_DELAY_MS);
    }
    return [];
  }
}
