import { describe, expect, it } from 'vitest';
import { findReferences, uncheckedReferences } from '../../src/references';

const keys = (text: string): string[] => findReferences(text).map((r) => r.key);

describe('findReferences', () => {
  it('finds variable and parameter types', () => {
    expect(
      keys(`    procedure Touch(var Cust: Record Customer; Symb: Enum "Barcode Symbology")
    var
        Post: Codeunit "Sales-Post";
        Card: TestPage "Customer Card";
        Provider: Interface "Barcode Font Provider";
        Cust2: Record Customer temporary;`),
    ).toEqual(['table|customer', 'enum|barcode symbology', 'codeunit|sales-post', 'page|customer card', 'interface|barcode font provider', 'table|customer']);
  });

  it('finds names around ::', () => {
    expect(
      keys(`        Id := Database::Customer;
        Page.Run(Page::"Customer Card");
        Txt := Format("Barcode Symbology"::Code39);
        Txt := Format(Enum::"Barcode Symbology"::Code39);
        foreach Ordinal in Enum::"Barcode Symbology 2D".Ordinals() do;`),
    ).toEqual(['table|customer', 'page|customer card', 'enum|barcode symbology', 'enum|barcode symbology', 'enum|barcode symbology 2d']);
  });

  it('finds the publisher of an event subscriber', () => {
    expect(keys(`    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Sales-Post", OnBeforePostSalesDoc, '', false, false)]`)).toEqual([
      'enum|objecttype',
      'codeunit|sales-post',
    ]);
  });

  it('does not take the option of a field for an object', () => {
    expect(keys(`        if SalesHeader."Document Type" = SalesHeader."Document Type"::Order then`)).toEqual([]);
  });

  it('finds what an object extends and implements', () => {
    expect(keys('tableextension 50108 "Fx Cust Ext" extends Customer\n{\n}')).toEqual(['extended|customer']);
    expect(keys('codeunit 50127 "Fx" implements "Barcode Font Provider", IPrice\n{\n}')).toEqual([
      'interface|barcode font provider',
      'interface|iprice',
    ]);
  });

  it('finds names in properties', () => {
    expect(keys('    SourceTable = Customer;')).toEqual(['table|customer']);
    expect(keys('    LookupPageId = "Customer List";')).toEqual(['page|customer list']);
    expect(keys('    TableRelation = Customer."No." where(Blocked = const(" "));')).toEqual(['table|customer']);
    expect(keys('    TableRelation = if (Type = const(Item)) Item else if (Type = const(Resource)) Resource;')).toEqual([
      'table|item',
      'table|resource',
    ]);
    expect(keys('    CalcFormula = sum("Cust. Ledger Entry".Amount where("Customer No." = field("No.")));')).toEqual([
      'table|cust. ledger entry',
    ]);
    expect(keys(`    Permissions = tabledata Customer = R,
                  codeunit "Sales-Post" = X;`)).toEqual(['table|customer', 'codeunit|sales-post']);
    expect(keys('    RunObject = page "Customer List";')).toEqual(['page|customer list']);
    expect(keys('    Implementation = "Price Source" = "Price Source - Customer";')).toEqual([
      'implementation|price source',
      'implementation|price source - customer',
    ]);
  });

  it('finds page parts and data items', () => {
    expect(keys('            part(Lines; "Sales Order Subform")')).toEqual(['page|sales order subform']);
    expect(keys('        dataitem(Cust; Customer)')).toEqual(['table|customer']);
  });

  it('skips comments, strings, declarations, method calls and qualified names', () => {
    expect(
      keys(`codeunit 50100 "Fx Clean"
{
    // Record Customer
    /* Record Vendor
       Record Item */
    procedure Touch()
    begin
        Message('Record Customer');
        Codeunit.Run(50100);
        Report.RunModal(1);
        Id := Database::Microsoft.Sales.Customer.Customer;
    end;

    procedure Qualified(Cust: Record Microsoft.Sales.Customer.Customer)`),
    ).toEqual([]);
  });

  it('gives the position of the word and the name, also below a block comment and with CRLF', () => {
    expect(findReferences('/* a\r\n b */ x: Record Customer;\r\n  y: Page\r\n    "Customer Card";')).toEqual([
      { key: 'table|customer', line: 1, start: 9, end: 24 },
      { key: 'page|customer card', line: 3, start: 4, end: 19 },
    ]);
  });

  it('is not confused by text that is still being typed', () => {
    expect(keys('Cust: Record')).toEqual([]);
    expect(keys('Cust: Record "Cust')).toEqual(['table|cust']);
    expect(keys('SourceTable =')).toEqual([]);
    expect(keys('x := Database::')).toEqual([]);
    expect(keys('extends')).toEqual([]);
    expect(keys('/* never closed Record Customer')).toEqual([]);
  });
});

describe('uncheckedReferences', () => {
  const file = (usings: string[], body: string): string =>
    `namespace Fx;\n\n${usings.map((u) => `using ${u};\n`).join('')}\ncodeunit 50100 "Fx"\n{\n${body}\n}\n`;
  const fresh = (before: string, now: string, open: string[] = []): string[] =>
    uncheckedReferences(before, now, new Set(open)).map((r) => r.key);

  it('is empty when no object name was added', () => {
    const before = file(['A.B'], 'procedure T(C: Record Customer)');
    expect(fresh(before, before)).toEqual([]);
    expect(fresh(before, before.replace('procedure T', 'procedure Renamed'))).toEqual([]);
    expect(fresh(before, before.replace('Record Customer', 'Record Customer; D: Record Customer'))).toEqual([]);
  });

  it('lists each new name once', () => {
    const before = file([], 'procedure T(C: Record Customer)');
    const now = file([], 'procedure T(C: Record Customer; V: Record Vendor; W: Record vendor; I: Record "Item")');
    expect(fresh(before, now)).toEqual(['table|vendor', 'table|item']);
  });

  it('lists a name AL complained about where it is now, and not when it is gone', () => {
    const before = file([], 'procedure T(C: Record Customer; V: Record Vendor)');
    const moved = file([], '// one line more\nprocedure T(V: Record Vendor; C: Record Customer)');
    expect(uncheckedReferences(before, moved, new Set(['table|customer']))).toEqual([
      { key: 'table|customer', line: 6, start: 33, end: 48 },
    ]);
    const gone = file([], '// Record Customer\nprocedure T(V: Record Vendor)');
    expect(fresh(before, gone, ['table|customer'])).toEqual([]);
  });

  it('lists every name when a using was removed or replaced', () => {
    const body = 'procedure T(C: Record Customer; V: Record Vendor)';
    expect(fresh(file(['A.B', 'A.C'], body), file(['A.B'], body))).toEqual(['table|customer', 'table|vendor']);
    expect(fresh(file(['A.B'], body), file(['A.D'], body))).toEqual(['table|customer', 'table|vendor']);
  });

  it('lists every name when the namespace of the file changed', () => {
    const before = file([], 'procedure T(C: Record Customer)');
    expect(fresh(before, before.replace('namespace Fx;', 'namespace Fy;'))).toEqual(['table|customer']);
  });

  it('does not ask again because a using was added, moved or requoted', () => {
    const body = 'procedure T(C: Record Customer)';
    expect(fresh(file(['A.B'], body), file(['A.C', 'a."B"'], body))).toEqual([]);
  });
});
