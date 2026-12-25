/**
 * Characterization of the AL extension's own "Add all missing using statements in project" action.
 * Opt-in, because it needs a pristine project and its own VS Code launch:
 *
 *   set E2E_GREP=built-in
 *   npm run test:e2e
 *
 * It writes .e2e-tmp/builtin-fix.json. Nothing here asserts anything about the built-in action; the numbers
 * in docs/blog-notes.md come from this file.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { openProjectAndWaitForAl, outDir, sleep, uriOf } from './helpers';

const FILES = [
  'src/Tables/Case.table.al',
  'src/Codeunits/Closed.codeunit.al',
  'src/Codeunits/WithUsings.codeunit.al',
  'src/Codeunits/Ambiguous.codeunit.al',
  'src/Codeunits/Clean.codeunit.al',
];

function snapshot(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const rel of FILES) {
    const uri = uriOf(rel);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    out[rel] = {
      dirty: open?.isDirty ?? false,
      memoryText: open?.getText(),
      diskText: fs.readFileSync(uri.fsPath, 'utf8'),
    };
  }
  return out;
}

const suite = process.env.E2E_GREP?.includes('built-in') ? describe : describe.skip;

suite('built-in AL fix, for the notes', function () {
  it('runs "Add all missing using statements in project" and records the outcome', async function () {
    this.timeout(8 * 60_000);
    const observations: Record<string, unknown> = {};
    const save = (stage: string): void => {
      observations.stage = stage;
      fs.writeFileSync(path.join(outDir, 'builtin-fix.json'), JSON.stringify(observations, null, 2));
    };

    await openProjectAndWaitForAl();
    observations.before = snapshot();

    const caseUri = uriOf(FILES[0] as string);
    const diagnostic = vscode.languages.getDiagnostics(caseUri)[0];
    if (!diagnostic) throw new Error('no diagnostic on Case.table.al');
    const actions =
      (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction> | undefined>(
        'vscode.executeCodeActionProvider',
        caseUri,
        diagnostic.range,
      )) ?? [];
    const target = actions.find((a) => /Add all missing using statements in project/i.test(a.title));
    const command = target && ('command' in target && typeof target.command === 'object' ? target.command : (target as vscode.Command));
    observations.targetTitle = target?.title ?? null;
    save('code actions listed');
    if (!command) return;

    const started = Date.now();
    observations.commandOutcome = await Promise.race([
      Promise.resolve(vscode.commands.executeCommand(command.command, ...(command.arguments ?? []))).then(() => 'finished'),
      sleep(60_000).then(() => 'still running after 60 s'),
    ]);
    observations.commandMs = Date.now() - started;
    await sleep(15_000);
    observations.after = snapshot();
    observations.remainingDiagnostics = Object.fromEntries(
      FILES.map((rel) => [rel, vscode.languages.getDiagnostics(uriOf(rel)).map((d) => d.message)]),
    );
    save('done');
  });
});
