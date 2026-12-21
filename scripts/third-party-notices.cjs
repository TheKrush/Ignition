// Writes THIRD_PARTY_NOTICES.md from the packages esbuild actually bundles.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const repo = path.resolve(__dirname, '..');

async function bundled(entry, platform) {
  const result = await esbuild.build({
    absWorkingDir: repo,
    entryPoints: [entry],
    bundle: true,
    platform,
    format: platform === 'node' ? 'cjs' : 'iife',
    external: ['vscode'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const output = Object.values(result.metafile.outputs)[0];
  return Object.entries(output.inputs)
    .filter(([, info]) => info.bytesInOutput > 0)
    .map(([file]) => /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1])
    .filter(Boolean);
}

(async () => {
  const names = new Set([
    ...(await bundled('src/extension.ts', 'node')),
    ...(await bundled('src/webview/main.tsx', 'browser')),
  ]);
  const sections = [...names].sort().map((name) => {
    const root = path.join(repo, 'node_modules', ...name.split('/'));
    const info = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const file = fs.readdirSync(root).find((entry) => /^licen[cs]e/i.test(entry));
    const text = file
      ? fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n').trim()
      : `Declared license: ${info.license}`;
    return `## ${name} ${info.version} (${info.license})\n\n\`\`\`text\n${text}\n\`\`\``;
  });
  fs.writeFileSync(
    path.join(repo, 'THIRD_PARTY_NOTICES.md'),
    `# Third-party notices\n\nIgnition for OpenCode bundles the following packages.\n\n${sections.join('\n\n')}\n`,
  );
  console.log([...names].sort().join(', '));
})();
