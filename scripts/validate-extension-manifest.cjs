const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const source = fs.readFileSync(path.join(repo, 'src', 'extension.ts'), 'utf8');
const failures = [];
const need = (condition, message) => condition || failures.push(message);

for (const key of ['name', 'displayName', 'version', 'publisher', 'license', 'icon', 'repository', 'engines', 'main']) {
  need(manifest[key], `package.json is missing "${key}"`);
}
need(manifest.sponsor?.url, 'package.json is missing the sponsor link');
need(fs.existsSync(path.join(repo, manifest.icon)), `icon not found: ${manifest.icon}`);

const declared = manifest.contributes.commands.map((command) => command.command);
const registered = [...source.matchAll(/(?:command|approvalCommand|stepCommand)\('(\w+)'/g)].map((match) => `ignition.${match[1]}`);
for (const command of declared) need(registered.includes(command), `declared but not registered: ${command}`);

for (const items of Object.values(manifest.contributes.menus)) {
  for (const item of items) need(declared.includes(item.command), `menu uses unknown command: ${item.command}`);
}

need(manifest.capabilities?.untrustedWorkspaces?.supported === false, 'untrusted workspaces must stay unsupported');
need(
  manifest.contributes.configuration.properties['ignition.opencodePath'].scope === 'machine',
  'ignition.opencodePath must be machine-scoped so a workspace cannot choose the executable',
);

if (failures.length) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log(`PASS: manifest is consistent (${declared.length} commands).`);
