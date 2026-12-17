import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MAX_ID } from '../common/id.pipe';
import { testUser } from '../common/testing';
import { NoticesController, ReadNoticesDto } from './notices.controller';
import type { NoticesAnswer, NoticesService } from './notices.service';

describe('NoticesController', () => {
  const ana = testUser({ id: 4, username: 'ana', name: 'Ana', role: 'AGENT' });
  const answer: NoticesAnswer = { items: [], unread: 0 };

  const setup = () => {
    const notices = { list: jest.fn().mockResolvedValue(answer), markUpTo: jest.fn().mockResolvedValue(answer), markOne: jest.fn().mockResolvedValue(answer) };
    return { notices, controller: new NoticesController(notices as unknown as NoticesService) };
  };

  // Who they are comes from the session: a request names no user, so nobody reads or marks the notices of another.
  it('reads and marks the notices of the user of the session, and answers the list', async () => {
    const { notices, controller } = setup();

    expect(await controller.list(ana)).toBe(answer);
    expect(await controller.read({ id: 12 }, ana)).toBe(answer);
    expect(await controller.readOne(5, ana)).toBe(answer);

    expect([notices.list.mock.calls, notices.markUpTo.mock.calls, notices.markOne.mock.calls]).toEqual([[[ana]], [[ana, 12]], [[ana, 5]]]);
  });

  it('refuses a mark of a notice that cannot be one, saying that it does not exist', async () => {
    const messages = async (body: object): Promise<string[]> =>
      (await validate(plainToInstance(ReadNoticesDto, body))).flatMap((error) => Object.values(error.constraints ?? {}));

    expect(await messages({ id: 12 })).toEqual([]);
    for (const id of [0, MAX_ID + 1]) expect(await messages({ id })).toEqual(['El aviso no existe']);
    expect(await messages({ id: 'doce' })).toContain('El aviso no existe');
  });
});
