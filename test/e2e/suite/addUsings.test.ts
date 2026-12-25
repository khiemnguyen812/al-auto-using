/**
 * End-to-end tests against the real AL language server. The tests run in order and share state:
 * each one starts from what the previous one left in the project.
 */
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { RunResult } from '../../../src/runner';
import { codeOf, openProjectAndWaitForAl, outDir, problems, sleep, uriOf, waitFor } from './helpers';

const CASE = 'src/Tables/Case.table.al';
const CLOSED = 'src/Codeunits/Closed.codeunit.al';
const WITH_USINGS = 'src/Codeunits/WithUsings.codeunit.al';
const AMBIGUOUS = 'src/Codeunits/Ambiguous.codeunit.al';
const CLEAN = 'src/Codeunits/Clean.codeunit.al';
const SUBSCRIBER = 'src/Codeunits/Subscriber.codeunit.al';
const CUST_EXT = 'src/Tables/CustExt.tableext.al';
const UNDECLARED = 'src/Codeunits/Undeclared.codeunit.al';
const EXTRA = 'src/Extra/Extra.codeunit.al';
const OTHER = 'src/Other/Other.codeunit.al';

const BOM = [0xef, 0xbb, 0xbf];
const FIX_ALL = 'Add all missing usings in this file';

const original: Record<string, string> = {};

function bytesOf(rel: string): Buffer {
  return fs.readFileSync(uriOf(rel).fsPath);
}

/** File text on disk without a BOM. */
function diskText(rel: string): string {
  const bytes = bytesOf(rel);
  const hasBom = BOM.every((b, i) => bytes[i] === b);
  return bytes.subarray(hasBom ? 3 : 0).toString('utf8');
}

function editorText(rel: string): string | undefined {
  const key = uriOf(rel).toString();
  return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key)?.getText();
}

/** The text of a fixture that has no usings, after `using <ns>;` was added below the namespace line. */
function withUsing(source: string, namespace: string): string {
  return source.replace(/^(namespace [^;]+;\n\n)/, `$1using ${namespace};\n\n`);
}

async function run<T = RunResult>(command: string, ...args: unknown[]): Promise<T> {
  const result = await vscode.commands.executeCommand<T | undefined>(command, ...args);
  assert.ok(result, `${command} returned no result`);
  return result;
}

async function waitForCode(rel: string, code: string, present: boolean, timeoutMs = 180_000): Promise<void> {
  await waitFor(
    `${code} to ${present ? 'appear on' : 'disappear from'} ${rel}`,
    () => ((problems(uriOf(rel), code).length > 0) === present ? true : undefined),
    timeoutMs,
  );
}

function waitForMissing(rel: string, present: boolean, timeoutMs = 180_000): Promise<void> {
  return waitForCode(rel, 'AL0185', present, timeoutMs);
}

async function usingFixesFor(rel: string, code: string): Promise<string[]> {
  const uri = uriOf(rel);
  const diagnostic = problems(uri, code)[0];
  assert.ok(diagnostic, `expected ${code} on ${rel}`);
  await vscode.workspace.openTextDocument(uri);
  const actions =
    (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction> | undefined>(
      'vscode.executeCodeActionProvider',
      uri,
      diagnostic.range,
      vscode.CodeActionKind.QuickFix.value,
    )) ?? [];
  return actions
    .map((a) => a.title.trim())
    .filter((t) => /^Add 'using /.test(t))
    .sort();
}

function writeProjectFile(rel: string, content: string): void {
  const file = uriOf(rel).fsPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('AL Auto Using with the real AL language server', function () {
  this.timeout(8 * 60_000);

  before(async function () {
    this.timeout(10 * 60_000);
    await openProjectAndWaitForAl();
    for (const rel of [CASE, CLOSED, WITH_USINGS, AMBIGUOUS, CLEAN, SUBSCRIBER, CUST_EXT, UNDECLARED]) original[rel] = diskText(rel);
    for (const rel of [CASE, CLOSED, WITH_USINGS, AMBIGUOUS]) await waitForMissing(rel, true);
    await waitForCode(SUBSCRIBER, 'AL0118', true);
    await waitForCode(CUST_EXT, 'AL0247', true);
    await waitForCode(UNDECLARED, 'AL0118', true);
  });

  it('adds its own quick fix next to the AL server fix', async function () {
    const uri = uriOf(CASE);
    const diagnostic = problems(uri, 'AL0185')[0];
    assert.ok(diagnostic, 'expected an AL0185 on Case.table.al');
    const actions =
      (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction> | undefined>(
        'vscode.executeCodeActionProvider',
        uri,
        diagnostic.range,
        vscode.CodeActionKind.QuickFix.value,
      )) ?? [];
    const titles = actions.map((a) => a.title.trim());
    assert.ok(titles.includes(FIX_ALL), `titles: ${titles.join(' | ')}`);
    assert.ok(titles.includes("Add 'using System.Text;'"), `titles: ${titles.join(' | ')}`);
  });

  it('canary: the AL server lists one quick fix per namespace for a name that exists in two apps', async function () {
    // The duplicate-name handling relies on this: two `Add 'using'` fixes means the name is ambiguous.
    assert.deepStrictEqual(await usingFixesFor(AMBIGUOUS, 'AL0185'), [
      "Add 'using Fixture.One;'",
      "Add 'using Microsoft.Sales.Customer;'",
    ]);
  });

  it('canary: AL0118 and AL0247 carry a using fix for object references, AL0118 for an undeclared variable does not', async function () {
    // Why the extension handles these codes, and why it must not cache an AL0118 answer by message alone.
    assert.deepStrictEqual(await usingFixesFor(SUBSCRIBER, 'AL0118'), ["Add 'using Microsoft.Sales.Posting;'"]);
    assert.deepStrictEqual(await usingFixesFor(CUST_EXT, 'AL0247'), ["Add 'using Microsoft.Sales.Customer;'"]);
    assert.deepStrictEqual(await usingFixesFor(UNDECLARED, 'AL0118'), []);
  });

  it('project run: fixes open and closed files and leaves the ambiguous name alone', async function () {
    const result = await run('alAutoUsing.addInActiveProject');
    assert.deepStrictEqual(
      { usingsAdded: result.usingsAdded, filesChanged: result.filesChanged, ambiguous: result.ambiguous, unresolved: result.unresolved },
      { usingsAdded: 5, filesChanged: 5, ambiguous: 1, unresolved: 1 },
      JSON.stringify(result),
    );

    // An event subscriber (AL0118) and an extension object (AL0247) are missing usings too.
    assert.strictEqual(diskText(SUBSCRIBER), withUsing(original[SUBSCRIBER] as string, 'Microsoft.Sales.Posting'));
    assert.strictEqual(diskText(CUST_EXT), withUsing(original[CUST_EXT] as string, 'Microsoft.Sales.Customer'));
    // A variable nobody declared has the same AL0118 message as Database::Customer, but it is not a missing using.
    assert.strictEqual(diskText(UNDECLARED), original[UNDECLARED]);

    // Case.table.al has an editor tab: edited in the editor and left unsaved.
    assert.strictEqual(editorText(CASE), withUsing(original[CASE] as string, 'System.Text'));
    const caseDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriOf(CASE).toString());
    assert.ok(caseDoc?.isDirty, 'the open file should be left unsaved');
    assert.strictEqual(diskText(CASE), original[CASE], 'the open file must not be written to disk');

    // Closed.codeunit.al is not open: written to disk, and its BOM is kept.
    assert.strictEqual(diskText(CLOSED), withUsing(original[CLOSED] as string, 'Microsoft.Sales.Customer'));
    assert.deepStrictEqual([...bytesOf(CLOSED).subarray(0, 3)], BOM, 'the UTF-8 BOM must survive');

    // WithUsings.codeunit.al: the new using lands in sorted order after the existing one.
    assert.strictEqual(
      diskText(WITH_USINGS),
      (original[WITH_USINGS] as string).replace('using Microsoft.Sales.Customer;\n', 'using Microsoft.Sales.Customer;\nusing System.Text;\n'),
    );

    // Ambiguous and Clean are untouched.
    assert.strictEqual(diskText(AMBIGUOUS), original[AMBIGUOUS]);
    assert.strictEqual(diskText(CLEAN), original[CLEAN]);

    // The compiler agrees: the errors are gone, except the one we skipped on purpose.
    for (const rel of [CASE, CLOSED, WITH_USINGS]) await waitForMissing(rel, false);
    await waitForCode(SUBSCRIBER, 'AL0118', false);
    await waitForCode(CUST_EXT, 'AL0247', false);
    assert.ok(problems(uriOf(AMBIGUOUS), 'AL0185').length > 0, 'the ambiguous name must still be an error');
    assert.ok(problems(uriOf(UNDECLARED), 'AL0118').length > 0, 'the undeclared variable must still be an error');
  });

  it('running it again changes nothing', async function () {
    const result = await run('alAutoUsing.addInActiveProject');
    assert.strictEqual(result.usingsAdded, 0, JSON.stringify(result));
    assert.strictEqual(result.filesChanged, 0);
    assert.strictEqual(result.ambiguous, 1);
  });

  it('a single file asks which namespace to use, listing every candidate', async function () {
    const window = vscode.window as unknown as { showQuickPick: (items: string[]) => Promise<string | undefined> };
    const realQuickPick = window.showQuickPick;
    let offered: string[] = [];
    window.showQuickPick = async (items) => {
      offered = [...items];
      return items.find((item) => item === 'Fixture.One');
    };
    try {
      const result = await run('alAutoUsing.addInActiveFile', uriOf(AMBIGUOUS));
      assert.strictEqual(result.usingsAdded, 1, JSON.stringify(result));
    } finally {
      window.showQuickPick = realQuickPick;
    }
    assert.deepStrictEqual(offered, ['Fixture.One', 'Microsoft.Sales.Customer']);
    assert.strictEqual(diskText(AMBIGUOUS), withUsing(original[AMBIGUOUS] as string, 'Fixture.One'));
    await waitForMissing(AMBIGUOUS, false);
  });

  it('folder run only touches that folder; the Explorer command handles a selection', async function () {
    const missing = (name: string, id: number): string =>
      `namespace Fixture.Codeunits;\n\ncodeunit ${id} "${name}"\n{\n    procedure Touch(Symbology: Enum "Barcode Symbology")\n    begin\n    end;\n}\n`;
    writeProjectFile(EXTRA, missing('Fx Extra', 50107));
    writeProjectFile(OTHER, missing('Fx Other', 50108));
    await waitForMissing(EXTRA, true);
    await waitForMissing(OTHER, true);

    const extra = await vscode.workspace.openTextDocument(uriOf(EXTRA));
    await vscode.window.showTextDocument(extra);
    const folder = await run('alAutoUsing.addInActiveFolder');
    assert.strictEqual(folder.usingsAdded, 1, JSON.stringify(folder));
    assert.ok(editorText(EXTRA)?.includes('using System.Text;'), 'the file in the folder should be fixed');
    assert.ok(!diskText(OTHER).includes('using System.Text;'), 'a file outside the folder must not be touched');

    const other = uriOf(OTHER);
    const selection = await run('alAutoUsing.addInSelection', other, [other]);
    assert.strictEqual(selection.usingsAdded, 1, JSON.stringify(selection));
    assert.ok(diskText(OTHER).includes('using System.Text;'));
  });

  it('on save: adds the using and saves the file again', async function () {
    const config = vscode.workspace.getConfiguration('alAutoUsing');
    await config.update('addOnSave', true, vscode.ConfigurationTarget.Workspace);
    try {
      const doc = await vscode.workspace.openTextDocument(uriOf(CLEAN));
      const editor = await vscode.window.showTextDocument(doc);
      const target = doc.getText().indexOf('Touch()');
      assert.ok(target >= 0);
      await editor.edit((edit) => {
        edit.replace(
          new vscode.Range(doc.positionAt(target), doc.positionAt(target + 'Touch()'.length)),
          'Touch(var Cust: Record Customer)',
        );
      });
      await doc.save();

      await waitFor(
        'the using to be added and saved',
        () => (diskText(CLEAN).includes('using Microsoft.Sales.Customer;') && !doc.isDirty ? true : undefined),
        3 * 60_000,
      );
      await waitForMissing(CLEAN, false);
    } finally {
      await config.update('addOnSave', false, vscode.ConfigurationTarget.Workspace);
    }
  });

  it('on save: when the compiler has already reported the error, the using is added within seconds', async function () {
    const config = vscode.workspace.getConfiguration('alAutoUsing');
    await config.update('addOnSave', true, vscode.ConfigurationTarget.Workspace);
    try {
      const doc = await vscode.workspace.openTextDocument(uriOf(CLEAN));
      const editor = await vscode.window.showTextDocument(doc);
      const target = doc.getText().indexOf('Touch(var Cust: Record Customer)');
      assert.ok(target >= 0, 'the previous test should have left the Customer parameter in place');
      const end = target + 'Touch(var Cust: Record Customer)'.length;
      await editor.edit((edit) => {
        edit.replace(
          new vscode.Range(doc.positionAt(target), doc.positionAt(end)),
          'Touch(var Cust: Record Customer; Symbology: Enum "Barcode Symbology")',
        );
      });
      // Like a person who types, waits a moment, then presses Ctrl+S: the error is on screen before the save.
      await waitForMissing(CLEAN, true);

      const started = Date.now();
      await doc.save();
      await waitFor(
        'the using to be added and saved',
        () => (diskText(CLEAN).includes('using System.Text;') && !doc.isDirty ? true : undefined),
        60_000,
        250,
      );
      const elapsed = Date.now() - started;
      console.log(`      on save with the error already reported: ${elapsed} ms from Ctrl+S to a saved file with the using`);
      assert.ok(elapsed < 15_000, `took ${elapsed} ms`);
      await waitForMissing(CLEAN, false);
    } finally {
      await config.update('addOnSave', false, vscode.ConfigurationTarget.Workspace);
    }
  });

  it('on save: an object reference reported as AL0118 gets its using, an undeclared variable is left alone', async function () {
    const config = vscode.workspace.getConfiguration('alAutoUsing');
    await config.update('addOnSave', true, vscode.ConfigurationTarget.Workspace);
    try {
      const doc = await vscode.workspace.openTextDocument(uriOf(CLEAN));
      const editor = await vscode.window.showTextDocument(doc);
      const begin = doc.getText().indexOf('begin');
      assert.ok(begin >= 0);
      await editor.edit((edit) => {
        edit.insert(doc.positionAt(begin + 'begin'.length), '\n        Codeunit.Run(Codeunit::"Sales-Post");\n        Vendor.FindFirst();');
      });
      await waitForCode(CLEAN, 'AL0118', true);

      await doc.save();
      await waitFor(
        'the using for the object reference to be added and saved',
        () => (diskText(CLEAN).includes('using Microsoft.Sales.Posting;') && !doc.isDirty ? true : undefined),
        60_000,
        250,
      );
      // Vendor is an undeclared variable: the error stays and no using for it appears.
      await sleep(8_000);
      assert.ok(!diskText(CLEAN).includes('Microsoft.Purchases.Vendor'), 'no using may be added for an undeclared variable');
      const left = problems(uriOf(CLEAN), 'AL0118').map((d) => d.message);
      assert.deepStrictEqual(left, ["The name 'Vendor' does not exist in the current context."]);
    } finally {
      await config.update('addOnSave', false, vscode.ConfigurationTarget.Workspace);
    }
  });

  after(async function () {
    // Leave a record of what the compiler still reports, to make failures easier to read.
    await sleep(1_000);
    const lines: string[] = [];
    for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
      if (!uri.fsPath.endsWith('.al')) continue;
      for (const d of diagnostics) lines.push(`${path.basename(uri.fsPath)}  ${codeOf(d)}  ${d.message}`);
    }
    fs.writeFileSync(path.join(outDir, 'remaining-diagnostics.txt'), lines.join('\n'));
  });
});
