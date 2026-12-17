import { mkdtemp, readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** How long an import of the command line may go without a sign before another process takes it for dead, and how often it gives one. */
export const SILENCE_MS = 10 * 60_000;
export const BEAT_MS = 30_000;

const PREFIX = 'soporte-importar-';

/**
 * Runs `work` with a folder of its own, for what an import of the command line writes while it reads its source:
 * the rows of a backup, in plain text. The folder goes at the end, whatever happens, and it is touched meanwhile:
 * one that nobody touches any more is of a process that was killed (`removeDeadFolders`).
 */
export async function withWorkFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), PREFIX));
  const beat = setInterval(() => void utimes(folder, new Date(), new Date()).catch(() => undefined), BEAT_MS);
  beat.unref();
  try {
    return await work(folder);
  } finally {
    clearInterval(beat);
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Takes away the folders that an import left because its process was killed. One that is of somebody else stays. */
export async function removeDeadFolders(): Promise<void> {
  const left = (await readdir(tmpdir(), { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name.startsWith(PREFIX));
  for (const { name } of left) {
    const folder = join(tmpdir(), name);
    const touched = await stat(folder).catch(() => null);
    if (touched && Date.now() - touched.mtimeMs > SILENCE_MS) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}
