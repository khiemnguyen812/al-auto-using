import * as vscode from 'vscode';
import { settings } from './config';

const ALWAYS_EXCLUDED = [
  '**/.alpackages/**',
  '**/.altestrunner/**',
  '**/.snapshots/**',
  '**/node_modules/**',
  '**/.git/**',
];

/** One glob for `findFiles`: the built-in exclusions plus `alAutoUsing.exclude`. */
export function excludeGlob(scope?: vscode.Uri): string {
  return `{${[...ALWAYS_EXCLUDED, ...settings.exclude(scope)].join(',')}}`;
}

export function findAlFilesIn(folder: vscode.Uri): Thenable<vscode.Uri[]> {
  return vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.al'), excludeGlob(folder));
}

export function findAlFilesInWorkspace(): Thenable<vscode.Uri[]> {
  return vscode.workspace.findFiles('**/*.al', excludeGlob());
}

/** Folders that contain an `app.json`, i.e. AL projects in the open workspace. */
export async function findProjectRoots(): Promise<vscode.Uri[]> {
  const manifests = await vscode.workspace.findFiles('**/app.json', excludeGlob());
  return manifests.map((manifest) => vscode.Uri.joinPath(manifest, '..'));
}

/**
 * The project folders, searched once and kept until an `app.json` appears or disappears or the workspace
 * folders change. Saving a file must not search the whole workspace every time.
 */
export class ProjectRoots implements vscode.Disposable {
  private cached: Promise<vscode.Uri[]> | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/app.json', false, true, false);
    const invalidate = (): void => {
      this.cached = undefined;
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(invalidate),
      watcher.onDidDelete(invalidate),
      vscode.workspace.onDidChangeWorkspaceFolders(invalidate),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('alAutoUsing.exclude')) invalidate();
      }),
    );
  }

  get(): Promise<vscode.Uri[]> {
    this.cached ??= findProjectRoots().catch((error: unknown) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}

/** The innermost project folder that contains the file. */
export function projectRootFor(uri: vscode.Uri, roots: readonly vscode.Uri[]): vscode.Uri | undefined {
  const file = uri.toString();
  let best: vscode.Uri | undefined;
  for (const root of roots) {
    const prefix = root.toString().replace(/\/?$/, '/');
    if (file.startsWith(prefix) && (!best || root.toString().length > best.toString().length)) best = root;
  }
  return best;
}

export function sameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  return a.toString() === b.toString();
}

export function dedupe(uris: readonly vscode.Uri[]): vscode.Uri[] {
  const seen = new Map<string, vscode.Uri>();
  for (const uri of uris) seen.set(uri.toString(), uri);
  return [...seen.values()];
}
