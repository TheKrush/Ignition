// Workspace containment: which files Ignition may read, attach or open for the user.
import { lstat, realpath, stat } from 'node:fs/promises';
import { unlinked } from '../core/plain';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** True when `target` is a path strictly below `root`, compared without touching the disk. */
export function isInside(root: string, target: string): boolean {
  const base = resolve(root);
  const full = resolve(base, target);
  const inside = relative(base, full);
  // `relative` returns an absolute path for another drive.
  return !!inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * The real location of `path`, with links and junctions followed. A path that does not exist yet
 * is judged by its nearest existing parent, so `link/new.txt` is still seen as being behind `link`.
 * Any other failure throws, which callers treat as "not inside".
 */
async function canonical(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return await realpath(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A link whose target is missing still points somewhere else.
    if ((await lstat(full).catch(() => undefined))?.isSymbolicLink()) throw error;
    const parent = dirname(full);
    if (parent === full) throw error;
    return join(await canonical(parent), basename(full));
  }
}

/** What stands in the way of opening a folder OpenCode named, or undefined. A network path is not touched to find out. */
export async function folderProblem(directory: string): Promise<string | undefined> {
  if (!isAbsolute(directory) || directory.includes('\0')) return 'OpenCode did not give a full path for that folder.';
  if (isNetworkPath(directory)) return undefined;
  const found = await stat(directory).catch(() => undefined);
  return found?.isDirectory() ? undefined : `${unlinked(directory)} was not found on this computer.`;
}

export function isNetworkPath(directory: string): boolean {
  return /^[\\/]{2}/.test(directory);
}

/** The real path of `target` when it is below `root` even after following links, otherwise undefined. */
export async function resolveInside(root: string, target: string): Promise<string | undefined> {
  if (!isInside(root, target)) return undefined;
  try {
    const real = await canonical(resolve(root, target));
    return isInside(await canonical(root), real) ? real : undefined;
  } catch {
    return undefined;
  }
}

export async function isInsideReal(root: string, target: string): Promise<boolean> {
  return (await resolveInside(root, target)) !== undefined;
}
