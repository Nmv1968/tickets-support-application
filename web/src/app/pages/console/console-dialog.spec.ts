import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { textOf } from '../../testing/text';
import { ConsoleDialog } from './console-dialog';

@Component({
  imports: [ConsoleDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button type="button" id="opener" (click)="open.set(true)">Abrir</button>
    @if (open()) {
      <app-console-dialog title="Nuevo usuario" icon="account-outline" (closed)="closed()">
        <div class="overlay-body"><input cdkFocusInitial id="first" /></div>
      </app-console-dialog>
    }
  `,
})
class Host {
  readonly open = signal(false);
  times = 0;
  closed(): void {
    this.times++;
    this.open.set(false);
  }
}

describe('ConsoleDialog', () => {
  let fixture: ComponentFixture<Host>;
  let el: HTMLElement;

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    const opener = el.querySelector<HTMLElement>('#opener')!;
    opener.focus();
    opener.click();
    await show();
  });

  async function show(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const dialog = (): HTMLElement | null => el.querySelector('[role=dialog]');

  it('is named by its title, and starts on the control that is marked', () => {
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    expect(textOf(document.getElementById(dialog()!.getAttribute('aria-labelledby')!))).toBe('Nuevo usuario');
    expect(document.activeElement).toBe(el.querySelector('#first'));
  });

  const ways: Record<string, () => void> = {
    'its "×"': () => el.querySelector<HTMLElement>('button[aria-label=Cerrar]')!.click(),
    Escape: () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    'the area behind it': () => {
      const backdrop = el.querySelector<HTMLElement>('.modal-backdrop')!;
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) backdrop.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    },
  };
  for (const [way, leave] of Object.entries(ways)) {
    it(`is left once with ${way}, and the focus goes back to where it was`, async () => {
      leave();
      await show();
      expect(fixture.componentInstance.times).toBe(1);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(el.querySelector('#opener'));
    });
  }
});
