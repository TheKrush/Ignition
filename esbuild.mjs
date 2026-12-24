import * as esbuild from 'esbuild';
import { existsSync, readdirSync, rmSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');

const node = { bundle: true, platform: 'node', format: 'cjs', target: 'node20', logLevel: 'warning' };

if (tests) {
  rmSync('out-test', { recursive: true, force: true });
  const entries = readdirSync('src/test')
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `src/test/${name}`);
  if (existsSync('src/test/live.ts')) entries.push('src/test/live.ts');
  await esbuild.build({ ...node, entryPoints: entries, outdir: 'out-test', external: ['vscode'] });
} else {
  const builds = [
    {
      ...node,
      entryPoints: ['src/extension.ts'],
      outfile: 'out/extension.js',
      external: ['vscode'],
      minify: !watch,
    },
    {
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      logLevel: 'warning',
      entryPoints: ['src/webview/main.tsx'],
      outfile: 'out/webview.js',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      minify: !watch,
    },
    {
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      logLevel: 'warning',
      entryPoints: ['src/webview/settings.tsx'],
      outfile: 'out/settings.js',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      minify: !watch,
    },
    {
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      logLevel: 'warning',
      entryPoints: ['src/webview/changes.tsx'],
      outfile: 'out/changes.js',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      minify: !watch,
    },
  ];
  for (const options of builds) {
    if (watch) await (await esbuild.context(options)).watch();
    else await esbuild.build(options);
  }
}
