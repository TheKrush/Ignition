// Workspace containment: which files Ignition may read, attach or open for the user.
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** True when `target` is a path strictly below `root`, compared without touching the disk. */
export function isInside(root: string, target: string): boolean {
  const base = resolve(root);
  const full = resolve(base, target);
  const inside = relative(base, full);
  // `relative` returns an absolute path for another drive.
  return !!inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** Like `isInside`, but follows links and junctions, so a link inside the folder cannot lead out of it. */
export async function isInsideReal(root: string, target: string): Promise<boolean> {
  if (!isInside(root, target)) return false;
  return isInside(await canonical(root), await canonical(resolve(root, target)));
}
