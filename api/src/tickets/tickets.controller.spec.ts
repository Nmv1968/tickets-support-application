import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NoteDto, TicketsController } from './tickets.controller';
import type { TicketDetailDto } from './ticket-mappers';
import type { TicketsService } from './tickets.service';

describe('observation input', () => {
  /** What the person would read for this request body: the messages of the 400, none when it is accepted. */
  const errors = async (input: Record<string, unknown>): Promise<string[]> =>
    (await validate(plainToInstance(NoteDto, input))).flatMap((error) => Object.values(error.constraints ?? {}));

  it('says in Spanish that an observation is empty or too long', async () => {
    expect(await errors({ text: '' })).toEqual(['La observación está vacía']);
    expect(await errors({ text: 'x'.repeat(5001) })).toEqual(['La observación no puede tener más de 5000 caracteres']);
  });

  it('accepts an observation of up to 5000 characters', async () => {
    expect(await errors({ text: 'x' })).toEqual([]);
    expect(await errors({ text: 'x'.repeat(5000) })).toEqual([]);
  });
});

// What the MCP server looks a case up by (docs/multi-tenant.md, phase 1B).
describe('a case by its code', () => {
  /** The GET routes of the controller, in the order Nest registers them: the order of its methods. */
  const getRoutes = (): string[] =>
    Object.getOwnPropertyNames(TicketsController.prototype)
      .map((name) => (TicketsController.prototype as unknown as Record<string, object>)[name])
      .filter((handler) => typeof handler === 'function' && Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET)
      .map((handler) => String(Reflect.getMetadata(PATH_METADATA, handler)));

  it('is GET /tickets/by-code/:code, after the reminders and before :id, which would read its path as an id', () => {
    expect(getRoutes()).toEqual(['/', 'reminders', 'by-code/:code', ':id']);
  });

  it('answers what the service finds for the code, as it was sent', async () => {
    const found = { id: 31, number: 12, code: 'SOP-00012' } as TicketDetailDto;
    const service = { getByCode: jest.fn().mockResolvedValue(found) };

    expect(await new TicketsController(service as unknown as TicketsService).getByCode('SOP-00012')).toBe(found);
    expect(service.getByCode).toHaveBeenCalledWith('SOP-00012');
  });
});
