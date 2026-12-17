import { TestBed } from '@angular/core/testing';
import { textOf } from '../../testing/text';
import { ProgressBar, progressText } from './progress';

describe('ProgressBar', () => {
  function bar(done: number, total: number | null): HTMLElement {
    const fixture = TestBed.createComponent(ProgressBar);
    fixture.componentRef.setInput('label', 'Adjuntos');
    fixture.componentRef.setInput('done', done);
    fixture.componentRef.setInput('total', total);
    fixture.componentRef.setInput('detail', progressText(done, total));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(Array.from(el.querySelectorAll('span'), textOf)).toEqual(['Adjuntos', progressText(done, total)]);
    return el.querySelector<HTMLElement>('[role=progressbar]')!;
  }
  const read = (element: HTMLElement): (string | null)[] => ['aria-label', 'aria-valuenow', 'aria-valuetext'].map((name) => element.getAttribute(name));

  it('says how much of it is done, for the eye and for a screen reader', () => {
    const element = bar(30, 120);
    expect(read(element)).toEqual(['Adjuntos', '25', '30 de 120']);
    expect((element.firstElementChild as HTMLElement).style.width).toBe('25%');
  });

  it('gives no percentage while nobody knows of how many, and never more than everything', () => {
    expect(read(bar(18204, null))).toEqual(['Adjuntos', null, '18204']);
    expect(read(bar(5, 4))[1]).toBe('100');
    expect(read(bar(0, 0))[1]).toBe('100');
  });
});
