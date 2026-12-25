/**
 * Probe: which AL reference forms report which diagnostic code when the `using` is missing, and for which
 * of them does the AL server offer `Add 'using X;'`? Opt-in, it adds broken files to the project:
 *
 *   set E2E_GREP=probe
 *   npm run test:e2e
 *
 * Writes .e2e-tmp/probe.json. The default of `alAutoUsing.diagnosticCodes` is based on this file.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { codeOf, openProjectAndWaitForAl, outDir, sleep, uriOf, waitFor } from './helpers';

const FORMS: Record<string, string> = {
  'VarTypes.codeunit.al': `namespace Fixture.Probe;

codeunit 50120 "Fx Probe Var Types"
{
    procedure Touch()
    var
        Cust: Record Customer;
        Provider: Interface "Barcode Font Provider";
        Symb: Enum "Barcode Symbology";
        Poster: Codeunit "Sales-Post";
        Card: Page "Customer Card";
    begin
    end;
}
`,
  'ScopeOperator.codeunit.al': `namespace Fixture.Probe;

codeunit 50121 "Fx Probe Scope Operator"
{
    procedure Touch()
    var
        Id: Integer;
        Txt: Text;
    begin
        Id := Database::Customer;
        Id := Page::"Customer Card";
        Id := Codeunit::"Sales-Post";
        Txt := Format(Enum::"Barcode Symbology"::Code39);
        Txt := Format("Barcode Symbology"::Code39);
        Page.Run(Page::"Customer Card");
        Codeunit.Run(Codeunit::"Sales-Post");
    end;
}
`,
  'CustExt.tableext.al': `namespace Fixture.Probe;

tableextension 50122 "Fx Probe Cust Ext" extends Customer
{
    fields
    {
        field(50122; "Fx Other Customer"; Code[20])
        {
            TableRelation = Customer;
        }
    }
}
`,
  'CustCardExt.pageext.al': `namespace Fixture.Probe;

pageextension 50123 "Fx Probe Cust Card Ext" extends "Customer Card"
{
}
`,
  'ProbeList.page.al': `namespace Fixture.Probe;

page 50124 "Fx Probe List"
{
    PageType = List;
    SourceTable = Customer;

    layout
    {
        area(Content)
        {
        }
    }
}
`,
  'Probe.permissionset.al': `namespace Fixture.Probe;

permissionset 50125 "Fx Probe"
{
    Permissions = tabledata Customer = R,
                  codeunit "Sales-Post" = X;
}
`,
  'Subscriber.codeunit.al': `namespace Fixture.Probe;

codeunit 50126 "Fx Probe Subscriber"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Sales-Post", OnBeforePostSalesDoc, '', false, false)]
    local procedure OnBeforePostSalesDoc()
    begin
    end;
}
`,
  'Implements.codeunit.al': `namespace Fixture.Probe;

codeunit 50127 "Fx Probe Implements" implements "Barcode Font Provider"
{
}
`,
  // Not a missing using: a variable that was never declared, with the name of a table and of a codeunit.
  'Undeclared.codeunit.al': `namespace Fixture.Probe;

codeunit 50128 "Fx Probe Undeclared"
{
    procedure Touch()
    begin
        Customer.FindFirst();
        Message(Customer.Name);
        "Sales-Post".Run();
    end;
}
`,
  // The same, in a file that already imports the namespace.
  'UndeclaredWithUsing.codeunit.al': `namespace Fixture.Probe;

using Microsoft.Sales.Customer;

codeunit 50129 "Fx Probe Undeclared 2"
{
    procedure Touch()
    begin
        Customer.FindFirst();
    end;
}
`,
};

const suite = process.env.E2E_GREP?.includes('probe') ? describe : describe.skip;

suite('probe: diagnostic codes of missing-using reference forms', function () {
  it('records code, message and offered using fixes for every form', async function () {
    this.timeout(8 * 60_000);
    await openProjectAndWaitForAl();

    const dir = uriOf('src/Probe').fsPath;
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(FORMS)) fs.writeFileSync(path.join(dir, name), content);

    await waitFor(
      'diagnostics on every probe file',
      () => (Object.keys(FORMS).every((n) => vscode.languages.getDiagnostics(uriOf(`src/Probe/${n}`)).length > 0) ? true : undefined),
      4 * 60_000,
    );
    await sleep(8_000);

    const observations: Record<string, unknown> = {};
    for (const name of Object.keys(FORMS)) {
      const uri = uriOf(`src/Probe/${name}`);
      const doc = await vscode.workspace.openTextDocument(uri);
      const rows: unknown[] = [];
      for (const d of vscode.languages.getDiagnostics(uri)) {
        const actions =
          (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction> | undefined>(
            'vscode.executeCodeActionProvider',
            uri,
            d.range,
            vscode.CodeActionKind.QuickFix.value,
          )) ?? [];
        rows.push({
          code: codeOf(d),
          severity: vscode.DiagnosticSeverity[d.severity],
          message: d.message,
          text: doc.getText(d.range),
          line: doc.lineAt(d.range.start.line).text.trim(),
          usingFixes: actions.map((a) => a.title.trim()).filter((t) => /^Add 'using /.test(t)),
        });
      }
      observations[name] = rows;
    }

    // Summary: per code, how many diagnostics and how many of them have a using fix.
    const summary: Record<string, { diagnostics: number; withUsingFix: number }> = {};
    for (const rows of Object.values(observations) as Array<Array<{ code?: string; usingFixes: string[] }>>) {
      for (const row of rows) {
        const key = row.code ?? '(none)';
        const entry = (summary[key] ??= { diagnostics: 0, withUsingFix: 0 });
        entry.diagnostics++;
        if (row.usingFixes.length > 0) entry.withUsingFix++;
      }
    }
    fs.writeFileSync(path.join(outDir, 'probe.json'), JSON.stringify({ summary, observations }, null, 2));
  });
});
