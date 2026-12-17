import { Slots } from './slots';

describe('Slots', () => {
  it('gives each one up to max places, and no more until one of theirs is given back', () => {
    const slots = new Slots(2);
    const first = slots.claim(5);
    expect(slots.claim(5)).not.toBeNull();

    expect(slots.claim(5)).toBeNull();
    expect(slots.claim(6)).not.toBeNull();

    first?.();
    expect(slots.claim(5)).not.toBeNull();
  });

  it('gives several places at once, or none of them when they do not all fit', () => {
    const slots = new Slots(10);
    const six = slots.claim(5, 6);
    expect(six).not.toBeNull();

    expect(slots.claim(5, 5)).toBeNull();
    expect(slots.claim(5, 4)).not.toBeNull();

    six?.();
    expect(slots.claim(5, 7)).toBeNull();
    expect(slots.claim(5, 6)).not.toBeNull();
  });

  it('frees a place once, however many times it is given back', () => {
    const slots = new Slots(2);
    const first = slots.claim(5);
    slots.claim(5);

    first?.();
    first?.();

    expect(slots.claim(5)).not.toBeNull();
    expect(slots.claim(5)).toBeNull();
  });
});
