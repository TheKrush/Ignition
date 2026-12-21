// Finds the OpenCode v2 executable. On Windows the npm install exposes a `.cmd` shim,
// which cannot be spawned without a shell, so it is mapped to the real `.exe`.
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function fromShim(shim: string): string | undefined {
  const real = join(dirname(shim), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  return isFile(real) ? real : undefined;
}

export function findOpenCode(
  setting: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const windows = platform === 'win32';
  const configured = setting.trim();
  if (configured) {
    if (windows && /\.(cmd|bat|ps1)$/i.test(configured)) {
      const real = fromShim(configured);
      if (real) return real;
    } else if (isFile(configured)) {
      return configured;
    }
    throw new Error('ignition.opencodePath does not point to an OpenCode executable.');
  }
  const directories = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  directories.push(join(home, '.opencode', 'bin'));
  for (const directory of directories) {
    if (windows) {
      const exe = join(directory, 'opencode.exe');
      if (isFile(exe)) return exe;
      const shim = join(directory, 'opencode.cmd');
      const real = isFile(shim) ? fromShim(shim) : undefined;
      if (real) return real;
    } else {
      const binary = join(directory, 'opencode');
      if (isFile(binary)) return binary;
    }
  }
  throw new Error('OpenCode was not found. Install OpenCode v2 or set ignition.opencodePath.');
}
