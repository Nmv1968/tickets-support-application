import { compare, getRounds, hash, hashSync } from 'bcryptjs';
import { DUMMY_HASH } from '../auth/auth.service';
import { BUSY_MESSAGE, PASSWORD_COST, hasOldCost, hashPassword, loginName, passwordWork, seededUsernames } from './credentials';

describe('what a person logs in with', () => {
  it('writes a username without the spaces around it and in lowercase, however it was typed', () => {
    expect(loginName('  Ana.Torres ')).toBe('ana.torres');
    expect(loginName('admin')).toBe('admin');
  });

  // The seed makes these users, and checkEnv refuses a .env where they are one: both read them here.
  it('gives the usernames of the assistant and of the first administrator as stored, with their defaults', () => {
    expect(seededUsernames({})).toEqual({ assistant: 'claude', admin: 'admin' });
    expect(seededUsernames({ MCP_USERNAME: ' Soporte.IA ', ADMIN_USERNAME: 'Jefa ' })).toEqual({ assistant: 'soporte.ia', admin: 'jefa' });
  });

  // The login compares with DUMMY_HASH when the username has no password: of the same cost, it takes as long.
  it('stores a password as a bcrypt hash of the cost of DUMMY_HASH', async () => {
    const stored = await hashPassword('secreto1', 'prueba');

    expect(PASSWORD_COST).toBe(12);
    expect(getRounds(stored)).toBe(PASSWORD_COST);
    expect(getRounds(DUMMY_HASH)).toBe(PASSWORD_COST);
    await expect(compare('secreto1', stored)).resolves.toBe(true);
    await expect(compare('secreto2', stored)).resolves.toBe(false);
    // Of the ones of before, which go on working, the login knows which to store again.
    expect([hasOldCost(stored), hasOldCost(hashSync('secreto1', 10))]).toEqual([false, true]);
  });

  // bcryptjs gives the thread back after each piece, of up to 100 ms. With all of them at once, whatever else
  // the API does waited for a piece of each one at every step: these five steps, some 5 s.
  it('works one password at a time, so that the rest of the API goes on in between', async () => {
    const asked = [...Array.from({ length: 9 }, (_, i) => passwordWork(`10.0.0.${i}`, () => hash('secreto1', PASSWORD_COST))), hashPassword('secreto1', 1)];
    await new Promise((resolve) => setImmediate(resolve));

    const from = performance.now();
    for (let step = 0; step < 5; step++) await new Promise((resolve) => setImmediate(resolve));
    const took = performance.now() - from;

    await Promise.all(asked);
    expect(took).toBeLessThan(1_500);
  }, 60_000);

  it('refuses the password after the fifty that an address may have waiting, and not the one of another', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const asked = Array.from({ length: 50 }, () => passwordWork('10.0.0.1', () => gate));

    await expect(passwordWork('10.0.0.1', () => gate)).rejects.toMatchObject({ status: 429, message: BUSY_MESSAGE, retryAfter: 5 });
    asked.push(passwordWork('10.0.0.2', () => gate));

    open();
    await expect(Promise.all(asked)).resolves.toHaveLength(51);
  });
});
