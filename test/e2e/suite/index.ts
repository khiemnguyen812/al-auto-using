import Mocha from 'mocha';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Entry point that VS Code calls inside the test instance. Runs every *.test.js next to it. */
export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'bdd', color: false, timeout: 10 * 60_000, grep: process.env.E2E_GREP || undefined });
  for (const file of fs.readdirSync(__dirname)) {
    if (file.endsWith('.test.js')) mocha.addFile(path.join(__dirname, file));
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures > 0 ? reject(new Error(`${failures} e2e test(s) failed`)) : resolve()));
  });
}
