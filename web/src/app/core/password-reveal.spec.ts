import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { resizeScreen } from '../testing/viewport';
import { PasswordReveal } from './password-reveal';

@Component({
  imports: [FormsModule, PasswordReveal],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form (ngSubmit)="sent = sent + 1">
      <app-password-reveal id="password">
        <input id="password-box" class="input px-2" name="password" type="password" autocomplete="current-password" [(ngModel)]="password" />
      </app-password-reveal>
      <app-password-reveal id="passphrase" what="frase de paso">
        <input name="passphrase" type="password" [(ngModel)]="passphrase" />
      </app-password-reveal>
      @for (field of fields; track field.name) {
        <app-password-reveal [id]="field.name">
          <input [name]="field.name" [type]="field.type" [(ngModel)]="field.value" />
        </app-password-reveal>
      }
      <button id="send" type="submit">Ingresar</button>
    </form>
  `,
})
class Host {
  readonly password = signal('clave-de-prueba');
  readonly passphrase = signal('');
  readonly fields = [
    { name: 'name', type: 'text', value: '' },
    { name: 'temporary', type: 'password', value: '' },
  ];
  sent = 0;
}

describe('PasswordReveal', () => {
  let fixture: ComponentFixture<Host>;
  let el: HTMLElement;
  const box = (id: string): HTMLInputElement => el.querySelector<HTMLInputElement>(`#${id} input`)!;
  const eye = (id: string): HTMLButtonElement | null => el.querySelector<HTMLButtonElement>(`#${id} button`);
  const icon = (id: string): string | null => eye(id)!.querySelector('app-icon')!.getAttribute('data-icon');

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  });

  async function press(id: string): Promise<void> {
    eye(id)!.click();
    await fixture.whenStable();
  }

  it('draws an eye that is a toggle named for what the field holds, its password hidden', () => {
    expect(box('password').type).toBe('password');
    expect(eye('password')!.type).toBe('button');
    expect(eye('password')!.getAttribute('aria-label')).toBe('Mostrar contraseña');
    expect(eye('password')!.getAttribute('aria-pressed')).toBe('false');
    expect(eye('password')!.getAttribute('aria-controls')).toBe('password-box');
    expect(icon('password')).toBe('eye-outline');
    expect(eye('passphrase')!.getAttribute('aria-label')).toBe('Mostrar frase de paso');
    // A field without an id: nothing to point at, not an empty reference.
    expect(eye('passphrase')!.hasAttribute('aria-controls')).toBeFalse();
  });

  it('shows what is typed and hides it again, with the same name and the state in aria-pressed', async () => {
    await press('password');
    expect(box('password').type).toBe('text');
    expect(box('password').value).toBe('clave-de-prueba');
    expect(eye('password')!.getAttribute('aria-label')).toBe('Mostrar contraseña');
    expect(eye('password')!.getAttribute('aria-pressed')).toBe('true');
    expect(icon('password')).toBe('eye-off-outline');
    // Only its own field.
    expect(box('passphrase').type).toBe('password');

    await press('password');
    expect(box('password').type).toBe('password');
    expect(eye('password')!.getAttribute('aria-pressed')).toBe('false');
    expect(icon('password')).toBe('eye-outline');
  });

  it('is pressed without sending the form', async () => {
    await press('password');
    expect(fixture.componentInstance.sent).toBe(0);
  });

  // The browser saves a password it was sent as one, and the screen does not keep it in view.
  it('hides the password again when its form is sent', async () => {
    await press('password');
    await press('passphrase');
    el.querySelector<HTMLButtonElement>('#send')!.click();
    await fixture.whenStable();

    expect(fixture.componentInstance.sent).toBe(1);
    expect([box('password').type, box('passphrase').type]).toEqual(['password', 'password']);
    expect([eye('password')!.getAttribute('aria-pressed'), eye('passphrase')!.getAttribute('aria-pressed')]).toEqual(['false', 'false']);
  });

  it('adds nothing around a field that is not one of a password, and an eye to one whose type is bound', () => {
    expect(eye('name')).toBeNull();
    expect(box('name').type).toBe('text');
    expect(eye('temporary')).not.toBeNull();
  });

  // The text ended under the eye, and the last letters typed were the ones not seen.
  it('keeps the text of the field out from under the eye, also of a field with a padding of its own', () => {
    for (const width of [1280, 375]) {
      resizeScreen(width, 800);
      const field = box('password');
      expect(parseFloat(getComputedStyle(field).paddingRight)).withContext(`${width} px`).toBeGreaterThanOrEqual(eye('password')!.offsetWidth);
      expect(parseFloat(getComputedStyle(box('name')).paddingRight)).withContext(`${width} px`).toBeLessThan(eye('password')!.offsetWidth);
    }
  });

  // A target a finger has to hit (.btn-icon): 44 px a side on a phone, at least 24 elsewhere, as high as its field.
  it('is as high as its field: 44 px a side on a phone', () => {
    resizeScreen(375, 800);
    expect([eye('password')!.offsetWidth, eye('password')!.offsetHeight]).toEqual([44, 44]);
    expect(box('password').offsetHeight).toBe(44);
    expect(box('name').offsetHeight).toBeLessThan(44);

    resizeScreen(1280, 800);
    expect(eye('password')!.offsetWidth).toBe(40);
    expect(eye('password')!.offsetHeight).toBe(box('password').offsetHeight);
    expect(eye('password')!.offsetHeight).toBeGreaterThanOrEqual(24);
  });
});
