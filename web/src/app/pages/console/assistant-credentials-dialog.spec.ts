import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { Confirm } from '../../core/confirm';
import { screenOf, toasts } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { AssistantCredentialsDialog, envFile } from './assistant-credentials-dialog';

const CREDENTIALS = { username: 'asistente-sur', password: 'una-clave-que-hizo-el-api', space: 'sur' };

describe('envFile', () => {
  it('has the three variables that the MCP server reads', () => {
    const [comment, ...lines] = envFile(CREDENTIALS).split('\n');
    expect(comment).toMatch(/^# /);
    expect(lines).toEqual(['MCP_USERNAME=asistente-sur', 'MCP_PASSWORD=una-clave-que-hizo-el-api', 'MCP_SPACE=sur', '']);
  });
});

describe('AssistantCredentialsDialog', () => {
  let ask: jasmine.Spy<Confirm['ask']>;
  let closed: jasmine.Spy;
  let fixture: ComponentFixture<AssistantCredentialsDialog>;
  let el: HTMLElement;

  beforeEach(() => (ask = spyOn(TestBed.inject(Confirm), 'ask').and.resolveTo(false)));

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  function open(): void {
    fixture = TestBed.createComponent(AssistantCredentialsDialog);
    fixture.componentRef.setInput('credentials', CREDENTIALS);
    closed = jasmine.createSpy('closed');
    fixture.componentInstance.closed.subscribe(closed);
    el = fixture.nativeElement as HTMLElement;
    render();
  }

  const { button, click, pressEscape } = screenOf(() => el, render);

  it('shows what it logs in with, and says that it is the one time', fakeAsync(() => {
    open();
    expect(Array.from(el.querySelectorAll('dd'), textOf)).toEqual(['asistente-sur', 'una-clave-que-hizo-el-api', 'sur']);
    expect(el.textContent).toContain('Guárdala ahora: no se vuelve a mostrar.');
    expect(document.activeElement).toBe(button('Descargar archivo'));
  }));

  it('asks before it goes while nobody kept the password', fakeAsync(() => {
    open();
    click(button('Cerrar'));
    pressEscape();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.calls.mostRecent().args[0].title).toBe('¿Cerrar sin guardar la contraseña?');
    expect(closed).not.toHaveBeenCalled();

    ask.and.resolveTo(true);
    click(button('Cerrar'));
    expect(closed).toHaveBeenCalledTimes(1);
  }));

  it('copies the password, and goes with no question after that', fakeAsync(() => {
    const write = spyOn(navigator.clipboard, 'writeText').and.resolveTo();
    open();
    click(button('Copiar contraseña'));
    expect(write).toHaveBeenCalledOnceWith(CREDENTIALS.password);
    expect(toasts()).toEqual(['Contraseña copiada']);
    expect(button('Copiada')).toBeTruthy();
    click(button('Cerrar'));
    expect(ask).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    tick(60_000);
  }));

  it('says how to copy it by hand when the browser does not, and still asks', fakeAsync(() => {
    spyOn(navigator.clipboard, 'writeText').and.rejectWith(new Error('NotAllowedError'));
    spyOn(document, 'execCommand').and.returnValue(false);
    open();
    click(button('Copiar contraseña'));
    expect(toasts()).toEqual(['No se pudo copiar. Selecciona la contraseña y usa Ctrl+C.']);
    click(button('Cerrar'));
    expect(ask).toHaveBeenCalledTimes(1);
    tick(60_000);
  }));

  it('downloads the file of the MCP server, made here', fakeAsync(() => {
    const made: Blob[] = [];
    const names: string[] = [];
    spyOn(URL, 'createObjectURL').and.callFake((blob) => {
      made.push(blob as Blob);
      return 'blob:env';
    });
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    open();
    click(button('Descargar archivo'));
    expect(names).toEqual(['soporte-sur.env']);
    expect(made[0].size).toBe(new Blob([envFile(CREDENTIALS)]).size);
    expect(toasts()).toEqual(['soporte-sur.env descargado']);
    click(button('Cerrar'));
    expect(ask).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    tick(60_000);
  }));
});
