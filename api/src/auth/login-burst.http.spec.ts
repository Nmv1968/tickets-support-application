import { Controller, Get, Module } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuditService } from '../audit/audit.service';
import { fakeAudit, fakeTenantPrisma, startedApp } from '../common/testing';
import { EventsService } from '../events/events.service';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

/** A route that, as any of the API, waits for something several times before it answers. */
@Controller('steps')
class StepsController {
  @Get()
  async steps(): Promise<string> {
    for (let step = 0; step < 5; step++) await new Promise((resolve) => setImmediate(resolve));
    return 'ok';
  }
}

// With the real bcrypt, at its real cost: the other specs of the login take it out. The twenty failed logins that
// an address may send in a minute, all at once, made every other request of every space wait some 4 s.
describe('many logins at once', () => {
  it('do not stop the other requests', async () => {
    let arrived = 0;
    const findUnique = (): Promise<null> => {
      arrived++;
      return Promise.resolve(null);
    };
    @Module({
      controllers: [AuthController, StepsController],
      providers: [
        { provide: TenantPrisma, useValue: fakeTenantPrisma({ user: { findUnique } }).client },
        { provide: JwtService, useValue: new JwtService({ secret: 'secreto-de-las-pruebas-de-32-caracteres' }) },
        { provide: AuditService, useValue: fakeAudit().service },
        AuthService,
        EventsService,
      ],
    })
    class TestModule {}
    const app = await startedApp(await Test.createTestingModule({ imports: [TestModule] }).compile());
    try {
      const http = request(app.getHttpServer());
      await http.get('/api/steps').expect(200);
      const logins = Array.from({ length: 20 }, (_, i) =>
        http
          .post('/api/auth/login')
          .send({ username: `nadie-${i}`, password: 'x' })
          .then(({ status }) => status),
      );
      // Each one is about to be compared, or is already.
      while (arrived < logins.length) await new Promise((resolve) => setImmediate(resolve));

      const from = performance.now();
      await http.get('/api/steps').expect(200);
      const took = performance.now() - from;

      expect(await Promise.all(logins)).toEqual(Array(20).fill(401));
      expect(took).toBeLessThan(1_500);
    } finally {
      await app.close();
    }
  }, 60_000);
});
