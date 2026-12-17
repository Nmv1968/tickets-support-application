import { HttpEventType } from '@angular/common/http';
import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Auth } from '../../core/auth';
import { httpTestBed } from '../../testing/http';
import { CONFLICT, NOT_FOUND } from '../../testing/spaces';
import { importJob, importUpload } from '../../testing/transfers';
import { withoutSpace } from '../../testing/users';
import { ImportUploads, LONGEST_WAIT_MS, RETRY_DELAYS_MS } from './import-uploads';

const UPLOADS = '/api/admin/imports/uploads';
const NO_CONTENT = { status: 204, statusText: 'No Content' };
const DOWN = { status: 503, statusText: 'Service Unavailable' };

/** A file whose pieces are read at once: the browser reads the ones of a real one outside of the clock of a spec. */
function fileOf(size: number, { name = 'paquete.zip', lastModified = 1, gone = false } = {}): File {
  const file = new File([], name, { lastModified });
  Object.defineProperty(file, 'size', { value: size });
  file.slice = (start = 0, end = size) => ({ arrayBuffer: () => (gone ? Promise.reject(new DOMException('', 'NotFoundError')) : Promise.resolve(new ArrayBuffer(Math.min(end, size) - start))) }) as Blob;
  return file;
}

describe('ImportUploads', () => {
  let http: HttpTestingController;
  let uploads: ImportUploads;

  beforeEach(() => {
    localStorage.clear();
    http = httpTestBed(provideRouter([]));
    TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
    uploads = TestBed.inject(ImportUploads);
  });

  afterEach(() => {
    http.verify();
    localStorage.clear();
  });

  /** Answers the only request to `url`. */
  function answer(method: string, url: string, body: object | null, status?: { status: number; statusText: string }): TestRequest {
    const made = http.expectOne({ method, url });
    made.flush(body, status);
    flushMicrotasks();
    return made;
  }
  const part = (number: number, status = NO_CONTENT): ArrayBuffer => answer('PUT', `${UPLOADS}/upload-1/parts/${number}`, null, status).request.body as ArrayBuffer;
  function send(file: File): void {
    expect(uploads.send(file)).toBeTrue();
    flushMicrotasks();
  }
  const begun = (file = fileOf(25)): void => {
    send(file);
    answer('POST', UPLOADS, importUpload());
  };
  /** Another tab of the same browser, later: nothing of the page is left but what the browser keeps. */
  function reload(): void {
    TestBed.resetTestingModule();
    http = httpTestBed(provideRouter([]));
    TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
    uploads = TestBed.inject(ImportUploads);
  }

  it('sends a file one part after the other, with how far it is, and has it opened', fakeAsync(() => {
    send(fileOf(25));
    expect(answer('POST', UPLOADS, importUpload()).request.body).toEqual({ name: 'paquete.zip', size: 25 });
    const first = http.expectOne(`${UPLOADS}/upload-1/parts/1`);
    first.event({ type: HttpEventType.UploadProgress, loaded: 4, total: 10 });
    expect(uploads.state()).toEqual({ name: 'paquete.zip', size: 25, sent: 4, step: 'sending', error: '' });
    first.flush(null, NO_CONTENT);
    flushMicrotasks();
    expect(uploads.state()?.sent).toBe(10);
    expect(part(2).byteLength).toBe(10);
    expect(part(3).byteLength).toBe(5);
    expect(uploads.state()).toEqual(jasmine.objectContaining({ sent: 25, step: 'opening' }));

    expect(uploads.opened()).toBe(0);
    expect(answer('POST', '/api/admin/imports', importJob()).request.body).toEqual({ uploadId: 'upload-1' });
    expect([uploads.state(), uploads.opened()]).toEqual([null, 1]);
    // Nothing to go on with any more.
    void uploads.recall();
  }));

  it('sends a part again when its failure may pass, waiting longer each time, and then stops until the person goes on', fakeAsync(() => {
    begun();
    part(1);
    for (const delay of RETRY_DELAYS_MS) {
      part(2, DOWN);
      tick(delay - 1);
      http.expectNone(`${UPLOADS}/upload-1/parts/2`);
      tick(1);
    }
    part(2, DOWN);
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'stopped', sent: 10, error: 'El servidor no está disponible. Intenta de nuevo en un momento.' }));

    uploads.resume();
    flushMicrotasks();
    // What the server has, and not what this page thinks it sent.
    answer('GET', `${UPLOADS}/upload-1`, importUpload({ received: [1, 2] }));
    expect(uploads.state()?.sent).toBe(20);
    part(3);
    answer('POST', '/api/admin/imports', importJob());
    expect(uploads.state()).toBeNull();
  }));

  // The four tries of before were over in 27 seconds, inside the minute of the limit: the upload always stopped.
  it('waits as long as a 429 asks for, and never more than the minute of the limits', fakeAsync(() => {
    begun();
    const busy = (seconds: string): void => {
      http.expectOne(`${UPLOADS}/upload-1/parts/1`).flush(null, { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': seconds } });
      flushMicrotasks();
    };
    const waited = (ms: number): void => {
      tick(ms - 1);
      http.expectNone(`${UPLOADS}/upload-1/parts/1`);
      tick(1);
    };
    busy('60');
    waited(60_000);
    // Less than it would wait anyway, more than it may, and what is no number.
    busy('2');
    waited(RETRY_DELAYS_MS[1]);
    busy('7200');
    waited(LONGEST_WAIT_MS);
    busy('Wed, 16 Dec 2026 10:00:00 GMT');
    waited(RETRY_DELAYS_MS[3]);
    part(1);
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'sending', sent: 10 }));
    part(2);
    part(3);
    answer('POST', '/api/admin/imports', importJob());
  }));

  it('does not insist on a failure that would be the same again', fakeAsync(() => {
    begun();
    answer('PUT', `${UPLOADS}/upload-1/parts/1`, { message: 'No queda espacio' }, CONFLICT);
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'stopped', error: 'No queda espacio' }));
  }));

  it('goes on with an upload the page left halfway, once the same file is chosen, and with no other', fakeAsync(() => {
    begun();
    part(1);
    reload();
    http.expectNone(UPLOADS);

    void uploads.recall();
    answer('GET', `${UPLOADS}/upload-1`, importUpload({ received: [1] }));
    expect(uploads.state()).toEqual({ name: 'paquete.zip', size: 25, sent: 10, step: 'waiting', error: '' });

    expect(uploads.send(fileOf(25, { lastModified: 2 }))).toBeFalse();
    expect(uploads.send(fileOf(24))).toBeFalse();
    expect(uploads.state()?.step).toBe('waiting');

    send(fileOf(25));
    answer('GET', `${UPLOADS}/upload-1`, importUpload({ received: [1] }));
    part(2);
    part(3);
    answer('POST', '/api/admin/imports', importJob());
    expect(uploads.opened()).toBe(1);
  }));

  it('says nothing of an upload the server does not have any more, and starts it again', fakeAsync(() => {
    begun();
    reload();
    void uploads.recall();
    answer('GET', `${UPLOADS}/upload-1`, { message: 'Ese archivo ya no está' }, NOT_FOUND);
    expect(uploads.state()).toBeNull();

    begun();
    part(1);
    answer('PUT', `${UPLOADS}/upload-1/parts/2`, { message: 'Ese archivo ya no está. Súbelo otra vez.' }, NOT_FOUND);
    expect(uploads.state()?.step).toBe('stopped');
    uploads.resume();
    flushMicrotasks();
    answer('GET', `${UPLOADS}/upload-1`, null, NOT_FOUND);
    answer('POST', UPLOADS, importUpload({ id: 'upload-2' }));
    expect(uploads.state()?.sent).toBe(0);
    answer('PUT', `${UPLOADS}/upload-2/parts/1`, { message: 'No' }, CONFLICT);
  }));

  it('leaves it when it is told to, and takes out of the server what it has of it', fakeAsync(() => {
    begun();
    const going = http.expectOne(`${UPLOADS}/upload-1/parts/1`);
    void uploads.discard();
    expect(going.cancelled).toBeTrue();
    expect(uploads.state()).toBeNull();
    answer('DELETE', `${UPLOADS}/upload-1`, null, NO_CONTENT);

    // Before the server said which one it is.
    send(fileOf(25));
    const beginning = http.expectOne({ method: 'POST', url: UPLOADS });
    void uploads.discard();
    beginning.flush(importUpload({ id: 'upload-3' }));
    flushMicrotasks();
    answer('DELETE', `${UPLOADS}/upload-3`, null, NO_CONTENT);
    expect(uploads.state()).toBeNull();
    void uploads.recall();
  }));

  it('says why a file cannot be imported, with nothing to go on with', fakeAsync(() => {
    const unfit = { status: 422, statusText: 'Unprocessable Entity' };
    send(fileOf(0));
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'refused', error: 'El archivo está vacío.' }));
    void uploads.discard();

    begun();
    answer('PUT', `${UPLOADS}/upload-1/parts/1`, { message: 'El archivo no es un paquete' }, unfit);
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'refused', error: 'El archivo no es un paquete' }));
    uploads.resume();
    void uploads.recall();
  }));

  it('asks for the file again when it cannot be read', fakeAsync(() => {
    begun(fileOf(25, { gone: true }));
    expect(uploads.state()).toEqual(jasmine.objectContaining({ step: 'waiting', error: 'No se pudo leer el archivo: cambió o ya no está donde estaba. Elígelo otra vez.' }));
  }));

  // It may have been the answer that was lost, and not the request.
  it('has the import read again when it does not know whether it was opened', fakeAsync(() => {
    send(fileOf(5));
    answer('POST', UPLOADS, importUpload({ size: 5 }));
    part(1);
    http.expectOne('/api/admin/imports').error(new ProgressEvent('error'));
    flushMicrotasks();
    expect([uploads.state()?.step, uploads.opened()]).toEqual(['stopped', 1]);
  }));

  it('stops with the session it is of, and is there when they come back', fakeAsync(() => {
    const auth = TestBed.inject(Auth);
    begun();
    const going = http.expectOne(`${UPLOADS}/upload-1/parts/1`);
    auth.user.set(withoutSpace({ id: 99, superadmin: true }));
    TestBed.tick();
    expect(going.cancelled).toBeTrue();
    expect(uploads.state()).toBeNull();
    void uploads.recall();
    http.expectNone(`${UPLOADS}/upload-1`);

    auth.user.set(withoutSpace({ superadmin: true }));
    TestBed.tick();
    void uploads.recall();
    answer('GET', `${UPLOADS}/upload-1`, importUpload());
    expect(uploads.state()?.step).toBe('waiting');
  }));

  it('asks before the page is closed only while it is sending', fakeAsync(() => {
    // The runner has one of its own.
    const runner = window.onbeforeunload;
    window.onbeforeunload = null;
    const asks = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    try {
      expect(asks()).toBeFalse();
      begun();
      expect(asks()).toBeTrue();
      answer('PUT', `${UPLOADS}/upload-1/parts/1`, { message: 'No' }, CONFLICT);
      expect(asks()).toBeFalse();
    } finally {
      window.onbeforeunload = runner;
    }
  }));
});
