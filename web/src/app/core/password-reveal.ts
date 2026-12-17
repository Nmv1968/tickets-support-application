import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, computed, inject, input, signal } from '@angular/core';
import { Icon } from './icon';

/**
 * A password field with an eye at its right end, which shows what is typed in it and hides it again:
 *
 *   <label class="label" for="password">Contraseña</label>
 *   <app-password-reveal>
 *     <input id="password" class="input" type="password" … />
 *   </app-password-reveal>
 *
 * The field keeps all it has (its label, its errors, its autocomplete): only its type changes, to
 * "text" while it is shown. Whoever is not sure of what they typed, or types slowly on a phone, reads
 * it before sending it, instead of finding out from an error.
 *
 * The eye is a toggle button: its name stays "Mostrar contraseña" and `aria-pressed` says whether the
 * password is shown, as a screen reader expects of a toggle; the eye crossed out says the same to
 * the eye. `what` is what the field holds where it is not a password: "frase de paso", "API key".
 *
 * Shown, it is hidden again when its form is sent: the browser saves a password it was sent as one,
 * and the screen does not keep it in view afterwards. Around a field that is not one of a password
 * (the fields of a form drawn by one loop) it adds nothing.
 */
@Component({
  selector: 'app-password-reveal',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'relative flex' },
  template: `
    <ng-content />
    @if (field(); as box) {
      <!-- As high as the field, which it is in. On a phone, 44 px a side: the field is as high (styles.css). -->
      <button
        type="button"
        class="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-control text-lg text-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:w-11"
        [attr.aria-label]="'Mostrar ' + what()"
        [attr.aria-pressed]="shown()"
        [attr.aria-controls]="box.id || null"
        (click)="show(!shown())"
      >
        <app-icon [name]="shown() ? 'eye-off-outline' : 'eye-outline'" />
      </button>
    }
  `,
})
export class PasswordReveal {
  /** What the field holds, as the name of the eye says it after "Mostrar". */
  readonly what = input('contraseña');

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  /**
   * Its field, if it is one of a password. Read once, the first time the eye is drawn: by then the
   * field is in it, with its type bound, and showing it changes that type.
   */
  protected readonly field = computed(() => {
    const box = this.host.querySelector('input');
    return box?.type === 'password' ? box : null;
  });
  protected readonly shown = signal(false);

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const form = this.field()?.form;
      if (!form) return;
      const hide = (): void => this.show(false);
      form.addEventListener('submit', hide);
      destroyRef.onDestroy(() => form.removeEventListener('submit', hide));
    });
  }

  protected show(shown: boolean): void {
    this.shown.set(shown);
    this.field()!.type = shown ? 'text' : 'password';
  }
}
