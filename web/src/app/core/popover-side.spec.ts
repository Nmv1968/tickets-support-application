import { popoverSide } from './popover-side';

/** A button from `x` to `x + 100` of the screen, inside a `<main>` that starts at `mainLeft`. */
function buttonAt(x: number, mainLeft: number): HTMLElement {
  const main = document.createElement('main');
  main.style.cssText = `position: fixed; top: 0; left: ${mainLeft}px; width: 600px; height: 100px; overflow: auto;`;
  const button = document.createElement('button');
  button.style.cssText = `position: fixed; left: ${x}px; width: 100px; box-sizing: border-box;`;
  main.append(button);
  document.body.append(main);
  return button;
}

describe('popoverSide', () => {
  const WIDTH_REM = 12;
  const rem = (): number => parseFloat(getComputedStyle(document.documentElement).fontSize);

  afterEach(() => document.querySelector('body > main')?.remove());

  it('opens under the right edge of the button where the popover fits', () => {
    expect(popoverSide(buttonAt(400, 0), WIDTH_REM)).toBe('right');
  });

  it('opens under its left edge where the popover would leave the screen', () => {
    expect(popoverSide(buttonAt(WIDTH_REM * rem() - 100, 0), WIDTH_REM)).toBe('left');
  });

  it('opens under its left edge where the sidebar would hide part of the popover', () => {
    const button = buttonAt(240, 224);

    expect(button.getBoundingClientRect().right - WIDTH_REM * rem()).toBeGreaterThan(8);
    expect(popoverSide(button, WIDTH_REM)).toBe('left');
  });
});
