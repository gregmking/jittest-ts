import fs from 'node:fs/promises';
import path from 'node:path';

/** True when anything (file, directory, or dangling link) exists at `p`. */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Returns the first existing `dir/<name>` among `names`, or `undefined`. */
export async function findFirstExisting(
  dir: string,
  names: readonly string[],
): Promise<string | undefined> {
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

/** Removes `p` only if it is a symlink/junction (never follows it). */
export async function unlinkIfSymlink(p: string): Promise<void> {
  try {
    const stat = await fs.lstat(p);
    if (stat.isSymbolicLink()) await fs.unlink(p);
  } catch {
    // Already removed or does not exist
  }
}

/** Creates a directory link: a junction on Windows (no admin rights needed), a symlink elsewhere. */
export async function linkDirectory(source: string, target: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
}
