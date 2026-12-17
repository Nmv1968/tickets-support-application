import { fork } from 'node:child_process';
import type { Serializable } from 'node:child_process';
import { extname } from 'node:path';

// Work that a file or a text somebody sent can make endless, or fill the memory with, goes in a process of its
// own with a limit of both: to open an .xlsx (transfer/xlsx-rows.ts) and to draw a PDF (draw-pdf.ts). In the process
// of the API it would stop every space, or end it. Not a thread, which nobody can stop in the middle of some loops.

/** The program of a process is compiled, as this file is, or the source itself in the tests, which have no build. */
const EXTENSION = extname(__filename);
const SOURCE_FLAGS = EXTENSION === '.ts' ? ['-r', 'ts-node/register/transpile-only'] : [];

/** The exit code of Node when it runs out of its heap, where a process does not end with a signal. */
const ABORTED = 134;

/** The process was ended before it answered: it ran out of its time or of its memory, as its message says. */
export class ProcessLimitError extends Error {}

export interface ProcessLimits {
  /** In milliseconds, its start included. */
  timeLimit: number;
  heapMb: number;
}

/**
 * What the program at `path`, given without its extension, answers to `message` in a process of its own, which ends
 * with the answer. It gets nothing of the environment of the API but what Node needs to start. Throws
 * `ProcessLimitError` when it passes one of its limits, and any other error when it ends by itself.
 */
export async function inLimitedProcess<T>(path: string, message: Serializable, { timeLimit, heapMb }: ProcessLimits): Promise<T> {
  const { PATH, SystemRoot } = process.env;
  const child = fork(`${path}${EXTENSION}`, {
    execArgv: [`--max-old-space-size=${heapMb}`, ...SOURCE_FLAGS],
    env: { PATH, ...(SystemRoot && { SystemRoot }) },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new ProcessLimitError(`${timeLimit} ms`)), timeLimit);
      child.once('message', (answer) => resolve(answer as T));
      child.on('error', reject);
      child.once('exit', (code, signal) => {
        if (signal || code === ABORTED) reject(new ProcessLimitError(`${signal ?? code}`));
        else reject(new Error(`The process of ${path} ended with code ${code} and no answer`));
      });
      // One that ended before it read the message says so in its exit.
      child.send(message, () => undefined);
    });
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
}
