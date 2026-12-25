import * as vscode from 'vscode';

/** The "AL Auto Using" output channel. */
export class Report implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('AL Auto Using');

  begin(title: string): void {
    this.channel.appendLine(`\n=== ${new Date().toLocaleTimeString()}  ${title} ===`);
  }

  line(text: string): void {
    this.channel.appendLine(text);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}

export function relative(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, true);
}
