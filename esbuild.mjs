import * as esbuild from 'esbuild';
import { readdirSync, rmSync } from 'node:fs';

const args = new Set(process.argv.slice(2));
const production = args.has('--production');
const watch = args.has('--watch');
const e2e = args.has('--e2e');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
let options;

if (e2e) {
  // Start clean: mocha loads every *.test.js it finds, so a stale file of a deleted test would still run.
  rmSync('out/e2e', { recursive: true, force: true });
  // The launcher runs in plain node, the suite runs inside VS Code. Test files stay separate
  // so that mocha can load them by name.
  const suiteDir = 'test/e2e/suite';
  const suiteFiles = readdirSync(suiteDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => `${suiteDir}/${f}`);
  options = {
    ...common,
    external: ['vscode', 'mocha'],
    entryPoints: ['test/e2e/runTest.ts', ...suiteFiles],
    outdir: 'out/e2e',
    outbase: 'test/e2e',
  };
} else {
  options = {
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
  };
}

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
