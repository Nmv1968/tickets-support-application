import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { STATUS_DELAY_MS } from '../../core/status';
import { buttonIn, isDisabled, said } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { ListState } from './list-state';

describe('ListState', () => {
  let fixture: ComponentFixture<ListState>;
  let el: HTMLElement;

  function show(inputs: { ready: boolean; loading: boolean; asked: boolean; error: string }): void {
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    tick(STATUS_DELAY_MS);
    fixture.detectChanges();
  }

  beforeEach(() => {
    fixture = TestBed.createComponent(ListState);
    el = fixture.nativeElement as HTMLElement;
  });

  it('says that the list is on its way, once for the eye and once for a screen reader', fakeAsync(() => {
    show({ ready: false, loading: true, asked: true, error: '' });
    expect(textOf(el.querySelector('[role=status]'))).toBe('Cargando…');
    const shown = el.querySelector('.card')!;
    expect(textOf(shown)).toBe('Cargando…');
    expect(shown.getAttribute('aria-hidden')).toBe('true');
  }));

  it('shows nothing once there is a list, also while it is read again by itself', fakeAsync(() => {
    show({ ready: true, loading: true, asked: false, error: '' });
    expect(textOf(el)).toBe('');
    expect(el.querySelector('.card')).toBeNull();
  }));

  it('says what failed, and offers to try again', fakeAsync(() => {
    const retry = jasmine.createSpy('retry');
    fixture.componentInstance.retry.subscribe(retry);
    show({ ready: false, loading: false, asked: false, error: 'No se pudieron cargar los espacios' });
    expect(textOf(el.querySelector('.alert-error'))).toBe('No se pudieron cargar los espacios');
    expect(said()).toEqual(['No se pudieron cargar los espacios']);
    expect(textOf(el)).not.toContain('Cargando');

    buttonIn(el, 'Reintentar').click();
    expect(retry).toHaveBeenCalledTimes(1);
    show({ ready: false, loading: true, asked: true, error: 'No se pudieron cargar los espacios' });
    expect(isDisabled(buttonIn(el, 'Reintentar'))).toBeTrue();
    tick(60_000);
  }));
});
