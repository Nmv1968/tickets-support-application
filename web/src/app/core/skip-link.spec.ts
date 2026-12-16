import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { SkipLink } from './skip-link';

@Component({
  imports: [SkipLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<app-skip-link [to]="main" /><button type="button">Menú</button><main #main id="contenido" tabindex="-1">Los casos</main>`,
})
class Host {}

describe('SkipLink', () => {
  it('is out of sight until it has the focus, and takes it to the screen without changing the address', () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const link = el.querySelector('a')!;

    expect(link.textContent?.trim()).toBe('Saltar al contenido');
    expect(link.getAttribute('href')).toBe('#contenido');
    expect(getComputedStyle(link).position).toBe('absolute');
    link.focus();
    expect(getComputedStyle(link).position).toBe('fixed');

    link.click();
    expect(document.activeElement).toBe(el.querySelector('main'));
    expect(location.hash).toBe('');
  });
});
