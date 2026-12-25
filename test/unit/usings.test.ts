import { describe, expect, it } from 'vitest';
import { applyInsertions, compareNames, parseHeader, planInsertions } from '../../src/usings';

/** Plan the insertions and apply them, the same way the extension does for a closed file. */
function fix(text: string, namespaces: string[]): { text: string; added: string[]; present: string[] } {
  const plan = planInsertions(text, namespaces);
  return { text: applyInsertions(text, plan.insertions), added: plan.added, present: plan.alreadyPresent };
}

const crlf = (s: string): string => s.replace(/\n/g, '\r\n');

describe('planInsertions - file without usings', () => {
  it('puts the using below the namespace, with a blank line around it', () => {
    const src = 'namespace A.B;\n\ntable 1 X\n{\n}\n';
    expect(fix(src, ['System.Text']).text).toBe('namespace A.B;\n\nusing System.Text;\n\ntable 1 X\n{\n}\n');
  });

  it('adds the blank line when the object follows the namespace directly', () => {
    const src = 'namespace A.B;\ntable 1 X\n{\n}';
    expect(fix(src, ['System.Text']).text).toBe('namespace A.B;\n\nusing System.Text;\n\ntable 1 X\n{\n}');
  });

  it('keeps CRLF line endings', () => {
    const src = crlf('namespace A.B;\n\ntable 1 X\n{\n}\n');
    expect(fix(src, ['System.Text']).text).toBe(crlf('namespace A.B;\n\nusing System.Text;\n\ntable 1 X\n{\n}\n'));
  });

  it('inserts several usings in sorted order', () => {
    const src = 'namespace A;\n\ncodeunit 1 X\n{\n}\n';
    const result = fix(src, ['System.Text', 'Microsoft.Sales.Customer']);
    expect(result.text).toBe('namespace A;\n\nusing Microsoft.Sales.Customer;\nusing System.Text;\n\ncodeunit 1 X\n{\n}\n');
    expect(result.added).toEqual(['Microsoft.Sales.Customer', 'System.Text']);
  });

  it('goes above the doc comment of the object', () => {
    const src = 'namespace A;\n\n/// <summary>\n/// doc\n/// </summary>\ntable 1 X\n{\n}\n';
    expect(fix(src, ['S']).text).toBe('namespace A;\n\nusing S;\n\n/// <summary>\n/// doc\n/// </summary>\ntable 1 X\n{\n}\n');
  });

  it('handles a file that ends right after the namespace line', () => {
    expect(fix('namespace A;', ['S']).text).toBe('namespace A;\n\nusing S;\n');
    expect(fix('namespace A;\n', ['S']).text).toBe('namespace A;\n\nusing S;\n');
  });

  it('works for a file without a namespace', () => {
    const src = '// Copyright\n\ntable 1 X\n{\n}\n';
    expect(fix(src, ['S']).text).toBe('// Copyright\n\nusing S;\n\ntable 1 X\n{\n}\n');
  });

  it('works for a file that starts with the object', () => {
    expect(fix('table 1 X\n{\n}\n', ['S']).text).toBe('using S;\n\ntable 1 X\n{\n}\n');
  });
});

describe('planInsertions - file with usings', () => {
  it('leaves out what the file has already, and its own namespace', () => {
    const src = 'namespace My.App;\n\nusing A.B;\n\ntable 1 X\n{\n}\n';
    expect(fix(src, ['my.app', 'a.b'])).toEqual({ text: src, added: [], present: ['my.app', 'a.b'] });
  });

  const sorted = 'namespace A;\n\nusing A.Enums;\nusing System.Text;\n\ntable 1 X\n{\n}\n';

  it('inserts into a sorted list at the sorted position', () => {
    expect(fix(sorted, ['B.Mid']).text).toBe(
      'namespace A;\n\nusing A.Enums;\nusing B.Mid;\nusing System.Text;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('appends after the last using when the new one sorts last', () => {
    expect(fix(sorted, ['Zed']).text).toBe(
      'namespace A;\n\nusing A.Enums;\nusing System.Text;\nusing Zed;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('inserts before the first using when the new one sorts first', () => {
    expect(fix(sorted, ['A.Code']).text).toBe(
      'namespace A;\n\nusing A.Code;\nusing A.Enums;\nusing System.Text;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('sorts a dot before a letter, like the namespace hierarchy does', () => {
    expect(fix(sorted, ['Aaa']).text).toBe(
      'namespace A;\n\nusing A.Enums;\nusing Aaa;\nusing System.Text;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('places two new usings, one in the middle and one at the end', () => {
    expect(fix(sorted, ['Zed', 'B.Mid']).text).toBe(
      'namespace A;\n\nusing A.Enums;\nusing B.Mid;\nusing System.Text;\nusing Zed;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('appends to an unsorted list instead of reordering it', () => {
    const src = 'namespace A;\n\nusing System.Text;\nusing A.Enums;\n\ntable 1 X\n{\n}\n';
    expect(fix(src, ['B.Mid']).text).toBe(
      'namespace A;\n\nusing System.Text;\nusing A.Enums;\nusing B.Mid;\n\ntable 1 X\n{\n}\n',
    );
  });

  it('skips usings that are already there, ignoring case and quotes', () => {
    const src = 'namespace A;\n\nusing "My Company".Sales;\nusing System.Text;\n\ntable 1 X\n{\n}\n';
    const result = fix(src, ['system.text', 'My Company.Sales']);
    expect(result.text).toBe(src);
    expect(result.added).toEqual([]);
    expect(result.present).toEqual(['system.text', 'My Company.Sales']);
  });

  it('ignores duplicates in the request', () => {
    const result = fix('namespace A;\n\ntable 1 X\n{\n}\n', ['S', 'S', 's']);
    expect(result.added).toEqual(['S']);
  });

  it('keeps CRLF when inserting next to existing usings', () => {
    expect(fix(crlf(sorted), ['B.Mid']).text).toBe(
      crlf('namespace A;\n\nusing A.Enums;\nusing B.Mid;\nusing System.Text;\n\ntable 1 X\n{\n}\n'),
    );
  });

  it('adds inside a #region Usings block', () => {
    const src = 'namespace A;\n\n#region Usings\nusing A.B;\nusing C.D;\n#endregion\n\ntable 1 X\n{\n}\n';
    expect(fix(src, ['E.F']).text).toBe(
      'namespace A;\n\n#region Usings\nusing A.B;\nusing C.D;\nusing E.F;\n#endregion\n\ntable 1 X\n{\n}\n',
    );
  });

  it('never anchors on a using inside an #if block, but still counts it as present', () => {
    const src = 'namespace A;\n\n#if CLEAN\nusing X.Y;\n#endif\n\ntable 1 X\n{\n}\n';
    const result = fix(src, ['S', 'X.Y']);
    expect(result.text).toBe('namespace A;\n\nusing S;\n\n#if CLEAN\nusing X.Y;\n#endif\n\ntable 1 X\n{\n}\n');
    expect(result.present).toEqual(['X.Y']);
  });
});

describe('parseHeader', () => {
  it('stops at the object and ignores using-like text in the body', () => {
    const header = parseHeader('namespace A;\n\nusing B;\n\ncodeunit 1 X\n{\n    // using C;\n}\n');
    expect(header.namespaceLine).toBe(0);
    expect(header.usings.map((u) => u.name)).toEqual(['B']);
  });

  it('reads quoted namespace parts', () => {
    const header = parseHeader('namespace "My Co".Sales;\n\nusing "My Co".Common;\n\ntable 1 X\n{\n}\n');
    expect(header.usings.map((u) => u.name)).toEqual(['"My Co".Common']);
  });

  it('skips block comments before the namespace', () => {
    const header = parseHeader('/* using Fake; */\nnamespace A;\nusing B;\ntable 1 X\n{\n}\n');
    expect(header.usings.map((u) => u.name)).toEqual(['B']);
  });
});

describe('compareNames', () => {
  it('is case-insensitive and ignores quotes', () => {
    expect(compareNames('System.Text', 'system.text')).toBe(0);
    expect(compareNames('"My Co".A', 'My Co.B')).toBe(-1);
  });
});
