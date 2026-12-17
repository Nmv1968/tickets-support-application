import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, effect, inject, signal, untracked } from '@angular/core';
import { AdminApi } from '../../core/admin-api';
import { Auth } from '../../core/auth';
import { Latest } from '../../core/loading';
import type { Turn } from '../../core/loading';
import type { ImportUpload } from '../../core/space-transfer';
import { errorMessage } from '../../core/ui';

/** How long it waits to send a part again after each failure that may pass by itself, in ms. After the last one the upload stops, and the person goes on with it. */
export const RETRY_DELAYS_MS = [1000, 3000, 8000, 15_000];
/** The longest wait the server may ask for: the minute that the limits of requests count in. */
export const LONGEST_WAIT_MS = 60_000;

/** The upload of a file to import, as a screen shows it. */
export interface UploadState {
  name: string;
  size: number;
  /** The bytes the server has, or that are gone to it. */
  sent: number;
  /**
   * `sending`; `opening`, once it has the whole file and is asked to read it; `stopped` by an `error`, to go
   * on from where it was; `waiting` for its file: the page was loaded again, and only the person can give it;
   * or `refused`, with its `error`: the file is none to import, and has to be another.
   */
  step: 'sending' | 'opening' | 'stopped' | 'waiting' | 'refused';
  error: string;
}

/** What this browser keeps of an upload: enough to know its file when it is chosen again. */
interface Kept {
  id: string;
  name: string;
  size: number;
  lastModified: number;
}

const isOf = (kept: Kept, file: File): boolean => kept.name === file.name && kept.size === file.size && kept.lastModified === file.lastModified;

/** The answer may be another one in a moment: there is no connection, the part was cut on its way (400), the API starts again, or there were too many requests. */
const mayPass = (error: unknown): boolean => error instanceof HttpErrorResponse && (error.status === 0 || error.status === 400 || error.status === 408 || error.status === 429 || error.status >= 500);
/** The wait a 429 asks for in `Retry-After`, in seconds: sent before, the part would be refused again. */
const askedWait = (error: unknown): number => {
  const seconds = error instanceof HttpErrorResponse && error.status === 429 ? Number(error.headers.get('Retry-After')) : 0;
  return Math.min((seconds || 0) * 1000, LONGEST_WAIT_MS);
};
const isGone = (error: unknown): boolean => error instanceof HttpErrorResponse && error.status === 404;
/** Nothing to try again: the file is too large, empty, or not what the API reads. */
const isRefused = (error: unknown): boolean => error instanceof FileRefused || (error instanceof HttpErrorResponse && (error.status === 413 || error.status === 422));

/** How many bytes of `size` the part `number` has. */
const bytesOf = ({ size, partSize }: ImportUpload, number: number): number => Math.min(partSize, size - (number - 1) * partSize);

/**
 * The upload of the file of an import, in parts (docs/multi-tenant.md 6.2): one at a time. It goes on while the
 * person looks at other screens, and what stops it, a connection that is lost or a page that is closed, leaves in the
 * server the parts it has: chosen again, the same file goes on from there. Once it is whole it is opened as
 * the import of the installation (`opened`).
 */
@Injectable({ providedIn: 'root' })
export class ImportUploads {
  private readonly api = inject(AdminApi);
  private readonly auth = inject(Auth);
  private readonly shown = signal<UploadState | null>(null);
  /** Null: there is none. */
  readonly state = this.shown.asReadonly();
  private readonly opens = signal(0);
  /** Goes up each time the server begins to read a file that was uploaded: the import there is, is another one. */
  readonly opened = this.opens.asReadonly();

  private readonly turns = new Latest();
  private file: File | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stop());
    // The session ended, or it is of somebody else: theirs stays in the server for when they come back.
    let owner = untracked(this.auth.user)?.id;
    effect(() => {
      const id = this.auth.user()?.id;
      if (id === owner) return;
      owner = id;
      this.stop();
    });
  }

  /** Whether there is an upload that stopped with the page, for the screen that can go on with it. Nothing is said of one that cannot be asked for. */
  async recall(): Promise<void> {
    const kept = this.kept();
    if (!kept || this.shown()) return;
    const turn = this.turns.next();
    try {
      const upload = await this.api.importUpload(kept.id);
      if (turn.current()) this.shown.set({ name: kept.name, size: kept.size, sent: bytesIn(upload), step: 'waiting', error: '' });
    } catch (error) {
      if (turn.current() && isGone(error)) this.keep(null);
    }
  }

  /** Uploads `file`, from where an upload of it stopped if there is one. False when there is one of another file, which has to be discarded first. */
  send(file: File): boolean {
    const kept = this.kept();
    if (kept && this.shown() && !isOf(kept, file)) return false;
    this.file = file;
    void this.run(file);
    return true;
  }

  /** Goes on with an upload that stopped. */
  resume(): void {
    if (this.file && this.shown()?.step === 'stopped') void this.run(this.file);
  }

  /** Leaves the upload, and takes what there is of it out of the server. */
  async discard(): Promise<void> {
    const kept = this.kept();
    this.stop();
    this.keep(null);
    // One nobody asks for any more goes by itself after a day.
    if (kept) await this.api.removeImportUpload(kept.id).catch(() => undefined);
  }

  private stop(): void {
    this.turns.end();
    this.file = null;
    this.shown.set(null);
  }

  private async run(file: File): Promise<void> {
    const turn = this.turns.next();
    this.shown.set({ name: file.name, size: file.size, sent: this.shown()?.sent ?? 0, step: 'sending', error: '' });
    // A question of the browser before the page goes, and the upload with it.
    const hold = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', hold);
    try {
      const upload = await this.begin(file, turn);
      await this.sendParts(file, upload, turn);
      if (!turn.current()) return;
      this.patch({ sent: file.size, step: 'opening' });
      await this.api.openImport({ uploadId: upload.id });
      // Also when somebody gave up meanwhile: the file is of an import now, and no longer an upload.
      this.keep(null);
      this.opens.update((count) => count + 1);
      if (turn.current()) this.stop();
    } catch (error) {
      if (!turn.current()) return;
      // Its answer may be what was lost: the file is being read then.
      if (this.shown()?.step === 'opening') this.opens.update((count) => count + 1);
      if (isRefused(error)) this.keep(null);
      this.patch({ step: isRefused(error) ? 'refused' : error instanceof FileGone ? 'waiting' : 'stopped', error: errorMessage(error) });
    } finally {
      window.removeEventListener('beforeunload', hold);
    }
  }

  /** The upload of `file` the server has, or a new one. */
  private async begin(file: File, turn: Turn): Promise<ImportUpload> {
    if (!file.size) throw new FileRefused('El archivo está vacío.');
    const kept = this.kept();
    if (kept && isOf(kept, file)) {
      try {
        return await this.api.importUpload(kept.id);
      } catch (error) {
        // It was there too long, or the server started again: from the start.
        if (!isGone(error)) throw error;
      }
    } else if (kept) {
      await this.api.removeImportUpload(kept.id).catch(() => undefined);
    }
    const upload = await this.api.createImportUpload({ name: file.name, size: file.size });
    if (!turn.current()) {
      // Left before the server answered: nobody will send it anything.
      await this.api.removeImportUpload(upload.id);
      turn.signal.throwIfAborted();
    }
    this.keep({ id: upload.id, name: file.name, size: file.size, lastModified: file.lastModified });
    return upload;
  }

  private async sendParts(file: File, upload: ImportUpload, turn: Turn): Promise<void> {
    const there = new Set(upload.received);
    let sent = bytesIn(upload);
    this.patch({ sent });
    for (let number = 1; (number - 1) * upload.partSize < file.size; number++) {
      if (there.has(number)) continue;
      const start = (number - 1) * upload.partSize;
      const bytes = await read(file.slice(start, start + upload.partSize));
      await this.sendPart(upload.id, number, bytes, turn, (gone) => this.patch({ sent: sent + Math.min(gone, bytes.byteLength) }));
      sent += bytes.byteLength;
      if (turn.current()) this.patch({ sent });
    }
  }

  private async sendPart(id: string, number: number, bytes: ArrayBuffer, turn: Turn, sent: (bytes: number) => void): Promise<void> {
    for (let failures = 0; ; failures++) {
      try {
        await this.api.sendImportPart(id, number, bytes, turn.signal, (gone) => turn.current() && sent(gone));
        return;
      } catch (error) {
        if (!turn.current() || !mayPass(error) || failures === RETRY_DELAYS_MS.length) throw error;
        const wait = Math.max(RETRY_DELAYS_MS[failures], askedWait(error));
        await new Promise((resolve) => setTimeout(resolve, wait));
        turn.signal.throwIfAborted();
      }
    }
  }

  private patch(change: Partial<UploadState>): void {
    this.shown.update((state) => state && { ...state, ...change });
  }

  private key(): string {
    return `st.import-upload.${this.auth.user()?.id}`;
  }

  private kept(): Kept | null {
    try {
      return JSON.parse(localStorage.getItem(this.key()) ?? 'null') as Kept | null;
    } catch {
      return null;
    }
  }

  private keep(kept: Kept | null): void {
    try {
      if (kept) localStorage.setItem(this.key(), JSON.stringify(kept));
      else localStorage.removeItem(this.key());
    } catch {
      // No room for it: the upload goes on, and only starts again if the page is closed.
    }
  }
}

/** The file cannot be read: only the person can say where it is. */
class FileGone extends Error {}
class FileRefused extends Error {}

/** The bytes the server has of an upload. */
const bytesIn = (upload: ImportUpload): number => upload.received.reduce((total, number) => total + bytesOf(upload, number), 0);

/** A piece of the file, from the disk: it may have been moved, or written again, since it was chosen. */
async function read(piece: Blob): Promise<ArrayBuffer> {
  try {
    return await piece.arrayBuffer();
  } catch {
    throw new FileGone('No se pudo leer el archivo: cambió o ya no está donde estaba. Elígelo otra vez.');
  }
}
