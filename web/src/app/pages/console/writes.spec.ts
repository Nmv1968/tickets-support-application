import { HttpErrorResponse } from '@angular/common/http';
import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { toasts } from '../../testing/screen';
import { consoleWrites, countOf, keepFocus, renameField } from './writes';
import type { Writes } from './writes';

describe('consoleWrites', () => {
  let reread: jasmine.Spy<() => void>;
  let writes: Writes;

  beforeEach(() => {
    reread = jasmine.createSpy('reread');
    writes = TestBed.runInInjectionContext(() => consoleWrites(reread));
  });

  it('makes the change, says so, and has the list read again', async () => {
    const made = writes.run(() => Promise.resolve({ id: 1 }), 'Espacio suspendido');
    expect(writes.busy()).toBeTrue();
    expect(reread).not.toHaveBeenCalled();

    expect(await made).toBeTrue();
    expect(writes.busy()).toBeFalse();
    expect(toasts()).toEqual(['Espacio suspendido']);
    expect(reread).toHaveBeenCalledTimes(1);
  });

  // What the person saw may be out of date: that is often why the API said no.
  it('says why not, and has the list read again too', async () => {
    const error = new HttpErrorResponse({ status: 409, error: { message: 'Es el espacio predeterminado' } });
    expect(await writes.run(() => Promise.reject(error), 'Espacio suspendido')).toBeFalse();
    expect(toasts()).toEqual(['Es el espacio predeterminado']);
    expect(writes.busy()).toBeFalse();
    expect(reread).toHaveBeenCalledTimes(1);
  });
});

describe('renameField', () => {
  const left = (value: string): { event: Event; field: HTMLInputElement } => {
    const field = document.createElement('input');
    field.value = value;
    return { field, event: { target: field } as unknown as Event };
  };

  it('stores the new name, without the spaces around it', async () => {
    const save = jasmine.createSpy('save').and.resolveTo(true);
    const { field, event } = left('  Equipo Sur ');
    await renameField(event, 'Equipo Norte', save);
    expect(save).toHaveBeenCalledOnceWith('Equipo Sur');
    expect(field.value).toBe('  Equipo Sur ');
  });

  it('goes back to the one there is when it is empty, the same or refused', async () => {
    const save = jasmine.createSpy('save').and.resolveTo(false);
    for (const typed of ['   ', ' Equipo Norte ', 'Equipo Sur']) {
      const { field, event } = left(typed);
      await renameField(event, 'Equipo Norte', save);
      expect(field.value).withContext(typed).toBe('Equipo Norte');
    }
    expect(save).toHaveBeenCalledOnceWith('Equipo Sur');
  });
});

describe('keepFocus', () => {
  it('gives the focus to the title when what had it leaves the screen, and not when nothing had it', () => {
    const [title, button] = [document.createElement('h1'), document.createElement('button')];
    title.tabIndex = -1;
    document.body.append(title, button);
    const injector = TestBed.inject(Injector);

    keepFocus(injector, title);
    TestBed.tick();
    expect(document.activeElement).toBe(document.body);

    button.focus();
    keepFocus(injector, title);
    button.remove();
    TestBed.tick();
    expect(document.activeElement).toBe(title);
    title.remove();
  });
});

describe('countOf', () => {
  it('counts in words', () => {
    expect([0, 1, 2].map((total) => countOf(total, 'caso', 'casos'))).toEqual(['0 casos', '1 caso', '2 casos']);
  });
});
