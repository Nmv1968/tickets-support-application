import { plainText } from './plain-text';

describe('plainText', () => {
  it('leaves what can be seen as it is', () => {
    for (const text of ['', 'Óptica Ñandú', 'a  b', '日本語 🚗', 'comillas «» "x"']) expect(plainText(text)).toBe(text);
  });

  it.each([
    ['an order to the terminal', '\u001b[31mrojo', '\ufffd[31mrojo'],
    ['the one of eight bits', '\u009b2J', '\ufffd2J'],
    ['an end of line', 'uno\r\ndos\u2028tres', 'uno\ufffd\ufffddos\ufffdtres'],
    ['a tab and a NUL', '\t\0', '\ufffd\ufffd'],
    ['what turns the direction of the text around', 'ana\u202enimda', 'ana\ufffdnimda'],
    ['half a surrogate pair', 'a\ud800', 'a\ufffd'],
  ])('changes %s for a mark', (_, text, shown) => expect(plainText(text)).toBe(shown));

  it('cuts what is too long, and says so', () => {
    expect(plainText('abcdef', 6)).toBe('abcdef');
    expect(plainText('abcdefg', 6)).toBe('abcdef…');
  });
});
