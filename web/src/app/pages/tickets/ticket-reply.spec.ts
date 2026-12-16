import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { SessionUser } from '../../core/api';
import { Auth } from '../../core/auth';
import { isDisabled, screenOf, toasts } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { sessionUser } from '../../testing/users';
import { TicketReply } from './ticket-reply';

interface State {
  reply: string;
  storedReply: string | null;
  replying: boolean;
  aiReady: boolean;
  unsaved: boolean;
}

// The block shows the reply of the draft and tells what the person does; copying is its own.
// The panel spec tries the AI and the save of the reply.
describe('TicketReply', () => {
  let fixture: ComponentFixture<TicketReply>;
  let el: HTMLElement;
  /** What the block told, in the order it told it. */
  let told: string[];

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])] });
    signIn(sessionUser());
  });

  function signIn(user: SessionUser): void {
    TestBed.inject(Auth).user.set(user);
  }

  function create(state: Partial<State> = {}): void {
    fixture = TestBed.createComponent(TicketReply);
    fixture.componentRef.setInput('canEdit', true);
    fixture.componentRef.setInput('canGenerate', true);
    el = fixture.nativeElement as HTMLElement;
    const given: State = { reply: '', storedReply: null, replying: false, aiReady: true, unsaved: false, ...state };
    for (const [name, value] of Object.entries(given)) fixture.componentRef.setInput(name, value);
    told = [];
    fixture.componentInstance.reply.subscribe((value) => told.push(`reply ${value}`));
    fixture.componentInstance.generate.subscribe(() => told.push('generate'));
    render();
  }

  function give(name: keyof State, value: State[keyof State]): void {
    fixture.componentRef.setInput(name, value);
    render();
  }

  const { find, button, click, type } = screenOf(() => el, render);
  const box = (): HTMLTextAreaElement => find('textarea[aria-label="Respuesta para el cliente"]');

  it('shows the reply of the draft, and gives back what is written in its box', fakeAsync(() => {
    create({ reply: 'Ya puede imprimir.' });
    expect(box().value).toBe('Ya puede imprimir.');

    type(box(), 'Ya puede imprimir desde el lunes.');
    expect(told).toEqual(['reply Ya puede imprimir desde el lunes.']);
  }));

  // Who may only solve cases has the AI write the reply, and writes it only while they solve one.
  it('is a text to read and to copy for who may not write it', fakeAsync(() => {
    create({ reply: 'Ya puede imprimir.' });
    fixture.componentRef.setInput('canEdit', false);
    render();
    expect(el.querySelector('textarea')).toBeNull();
    expect(textOf(el)).toContain('Ya puede imprimir.');
    expect(Array.from(el.querySelectorAll('button'), textOf)).toEqual(['Generar con IA', 'Copiar']);

    fixture.componentRef.setInput('canGenerate', false);
    render();
    expect(Array.from(el.querySelectorAll('button'), textOf)).toEqual(['Copiar']);
    give('reply', '');
    expect(el.querySelectorAll('button').length).toBe(0);
    expect(textOf(el)).toContain('Sin respuesta.');
  }));

  describe('the button of the AI', () => {
    it('drafts the message when the case has none, and drafts it again when it has one', fakeAsync(() => {
      create();
      click(button('Generar con IA'));
      expect(told).toEqual(['generate']);

      give('storedReply', 'Ya puede imprimir.');
      expect(isDisabled(button('Volver a generar'))).toBeFalse();
    }));

    it('says it is writing, and cannot be pressed again meanwhile', fakeAsync(() => {
      create({ replying: true });

      expect(isDisabled(button('Redactando…'))).toBeTrue();
      expect(find('button app-icon').getAttribute('data-icon')).toBe('loading');
    }));

    it('says what it does', fakeAsync(() => {
      create();

      expect(button('Generar con IA').title).toBe('Redacta el mensaje con el caso y sus observaciones');
      expect(el.textContent).not.toContain('Para redactarlo con IA');
      expect(button('Generar con IA').getAttribute('aria-describedby')).toBeNull();
    }));

    /** What the button says why it cannot be used: the line under the box it points at, which is on screen. */
    const reason = (): string => textOf(el.querySelector(`#${button('Generar con IA').getAttribute('aria-describedby')}`));

    // The AI writes from the stored case: it would leave out what the person is changing.
    it('waits for unsaved changes to be saved or discarded, and says why', fakeAsync(() => {
      create({ unsaved: true });

      expect(isDisabled(button('Generar con IA'))).toBeTrue();
      expect(button('Generar con IA').title).toBe('Actualiza o descarta los cambios primero: la IA redacta con el caso guardado');
      expect(reason()).toBe('Para redactarlo con IA, actualiza o descarta antes los cambios: la IA lee el caso guardado.');
    }));

    // The reason was only in the tooltip of a disabled button: a keyboard could not reach the button, nor a finger the tooltip.
    it('tells an administrator where to turn it on when no AI provider is active, on screen and tied to the button, and nothing about the changes', fakeAsync(() => {
      signIn(sessionUser({ role: 'ADMIN' }));
      create({ aiReady: false, unsaved: true });

      expect(isDisabled(button('Generar con IA'))).toBeTrue();
      // Within reach of the Tab key, to hear why.
      expect(button('Generar con IA').disabled).toBeFalse();
      expect(button('Generar con IA').title).toBe('Activa un proveedor en Configuración > IA');
      expect(reason()).toBe('Para redactarlo con IA, activa un proveedor en Configuración > IA.');
      expect(el.textContent).not.toContain('actualiza o descarta');
    }));

    // Configuración > IA is not among the tabs of an agent: they would look for it in vain.
    it('tells an agent that an administrator has to turn it on', fakeAsync(() => {
      create({ aiReady: false, unsaved: true });

      expect(isDisabled(button('Generar con IA'))).toBeTrue();
      expect(button('Generar con IA').title).toBe('Un administrador debe activar un proveedor en Configuración > IA');
      expect(reason()).toBe('Para redactarlo con IA, un administrador debe activar un proveedor en Configuración > IA.');
    }));

    // It goes with the permission of the tab, and not with being an administrator.
    it('tells whoever may configure the AI where to turn it on', fakeAsync(() => {
      signIn(sessionUser({ role: null, permissions: ['casos.ver', 'casos.editar', 'config.ia'] }));
      create({ aiReady: false });

      expect(button('Generar con IA').title).toBe('Activa un proveedor en Configuración > IA');
      expect(reason()).toBe('Para redactarlo con IA, activa un proveedor en Configuración > IA.');
    }));

    it('follows the role of the session when it changes on screen', fakeAsync(() => {
      create({ aiReady: false });
      expect(button('Generar con IA').title).toBe('Un administrador debe activar un proveedor en Configuración > IA');

      // Made administrator meanwhile: the shell reads the user again (Auth.refresh).
      signIn(sessionUser({ role: 'ADMIN' }));
      render();
      expect(button('Generar con IA').title).toBe('Activa un proveedor en Configuración > IA');
    }));
  });

  describe('"Copiar"', () => {
    it('has nothing to copy while the box holds only spaces', fakeAsync(() => {
      create({ reply: '   ' });

      expect(isDisabled(button('Copiar'))).toBeTrue();
    }));

    it('copies the reply as it is in its box, spaces around it aside, and says so for two seconds', fakeAsync(() => {
      spyOn(navigator.clipboard, 'writeText').and.resolveTo();
      create({ reply: ' Ya puede imprimir. ' });
      click(button('Copiar'));

      expect(navigator.clipboard.writeText).toHaveBeenCalledOnceWith('Ya puede imprimir.');
      expect(button('Copiado')).toBeDefined();
      tick(1999);
      render();
      expect(button('Copiado')).toBeDefined();
      tick(1);
      render();
      expect(button('Copiar')).toBeDefined();
    }));

    // The two seconds are a timer, and the app has no zone to tell Angular when it fires: the
    // label comes back on screen because it is a signal.
    it('goes back to "Copiar" on screen by itself, with nobody checking the screen', fakeAsync(() => {
      spyOn(navigator.clipboard, 'writeText').and.resolveTo();
      create({ reply: 'Ya puede imprimir.' });
      click(button('Copiar'));
      expect(button('Copiado')).toBeDefined();

      tick(2000);

      expect(button('Copiar')).toBeDefined();
    }));

    it('copied again, says so for two seconds from the second copy', fakeAsync(() => {
      spyOn(navigator.clipboard, 'writeText').and.resolveTo();
      create({ reply: 'Ya puede imprimir.' });
      click(button('Copiar'));
      tick(1500);
      click(button('Copiado'));

      tick(1999);
      render();
      expect(button('Copiado')).toBeDefined();
      tick(1);
      render();
      expect(button('Copiar')).toBeDefined();
    }));

    it('that could not copy says how to do it by hand', fakeAsync(() => {
      spyOn(navigator.clipboard, 'writeText').and.rejectWith(new Error('Not allowed'));
      spyOn(document, 'execCommand').and.returnValue(false);
      create({ reply: 'Ya puede imprimir.' });
      click(button('Copiar'));

      expect(toasts()).toEqual(['No se pudo copiar. Selecciona el texto y usa Ctrl+C.']);
      expect(button('Copiar')).toBeDefined();
    }));

    it('leaves nothing behind when the block goes away before the two seconds', fakeAsync(() => {
      spyOn(navigator.clipboard, 'writeText').and.resolveTo();
      const timers = spyOn(window, 'setTimeout').and.callThrough();
      const cleared = spyOn(window, 'clearTimeout').and.callThrough();
      create({ reply: 'Ya puede imprimir.' });
      click(button('Copiar'));
      const mark = timers.calls.all().find((call) => call.args[1] === 2000)!.returnValue;

      fixture.destroy();
      expect(cleared).toHaveBeenCalledWith(mark);
    }));
  });
});
