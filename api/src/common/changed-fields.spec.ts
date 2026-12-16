import { changedFields } from './changed-fields';

describe('changedFields', () => {
  it('keeps the fields that are not as they were, with both values', () => {
    expect(changedFields({ name: 'Ana', active: true, color: null }, { name: 'Ana', active: false, color: '#0c7beb' })).toEqual({
      before: { active: true, color: null },
      after: { active: false, color: '#0c7beb' },
    });
  });

  it('answers null when nothing changed', () => {
    expect(changedFields({ name: 'Ana', active: true }, { name: 'Ana', active: true })).toBeNull();
    expect(changedFields({}, {})).toBeNull();
  });
});
