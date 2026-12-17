import { isFlat, lines } from './lines';

const read = async (parts: string[], maxBytes: number): Promise<string[]> => {
  const found: string[] = [];
  const all = (async function* () {
    for (const part of parts) yield await Promise.resolve(Buffer.from(part));
  })();
  for await (const line of lines(all, maxBytes)) found.push(line.toString('utf8'));
  return found;
};

describe('lines', () => {
  it('gives the lines of a file that arrives in parts', async () => {
    expect(await read(['uno\nd', 'o', 's\n\ntres'], 10)).toEqual(['uno', 'dos', '', 'tres']);
  });

  it('refuses a longer one, as soon as it is, and says its limit', async () => {
    await expect(read(['corta\n', 'x'.repeat(70 * 1024)], 64 * 1024)).rejects.toThrow('tiene una fila de más de 64 KB');
    await expect(read(['x'.repeat(2 * 1024 * 1024)], 1024 * 1024)).rejects.toThrow('tiene una fila de más de 1 MB');
  });
});

describe('isFlat', () => {
  it.each<[string, number, boolean]>([
    ['{"id":1,"name":"uno"}', 2, true],
    ['{"id":1,"name":"uno"}', 1, false],
    // What is inside of a text is none, whatever it has and however it ends.
    [JSON.stringify({ text: '[{,,,,"[[[\\' }), 1, true],
    [JSON.stringify({ text: '\\"', x: [{}, {}, {}] }), 6, false],
    ['{"permissions":["casos.ver","exportar"]}', 3, true],
    ['[[[[[[[[', 7, false],
    ['"sin cerrar,,,,', 0, true],
    ['', 0, true],
  ])('counts the values of %s (%i at most: %s)', (text, most, flat) => expect(isFlat(Buffer.from(text), most)).toBe(flat));
});
