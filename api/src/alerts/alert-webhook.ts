import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { RefusedAddressError, guardedFetch } from '../ai/guarded-fetch';
import type { AddressRules } from '../ai/guarded-fetch';
import type { Send } from '../ai/types';
import { LOGIN_KINDS, alertText } from './alerts';
import type { AlertSpace, StoredAlert } from './alerts';

/** The alerts waiting for their turn at most: with a server that does not answer, the rest are counted and lost. They are all in the console. */
export const MAX_WAITING = 100;
/** The waiting ones with which one of failed logins no longer goes in: the rest of the places are for what nobody can cause from outside. */
export const MAX_WAITING_LOGINS = 50;

/** The longest one try takes, in ms. */
const TIMEOUT_MS = 5000;

/** How long after each try that failed comes the next one, in ms: three tries in all. */
export const RETRY_MS: readonly number[] = [1000, 5000];

/** How often the log says that the webhook fails, at most. */
const REPORT_EVERY_MS = 60_000;

/** The longest the API waits for the last alerts as it stops, in ms. */
const DRAIN_MS = 2000;

/** The webhook is somebody else's server: the same guard as the ones of AI, with a list of its own. */
const WEBHOOK_SERVER: AddressRules = {
  variable: 'ALERT_WEBHOOK_ALLOWED_HOSTS',
  internal: (host) => `${host} es de la red interna del servidor; si es ahí donde van, agrégalo a ALERT_WEBHOOK_ALLOWED_HOSTS en el archivo .env`,
  redirects: 'responde con una redirección a otra dirección, que no se sigue: escribe la dirección final en ALERT_WEBHOOK_URL',
};

/** The body of each request, as the README documents it. What it says is what the console does. */
export interface WebhookBody {
  id: number;
  kind: string;
  createdAt: string;
  /** In Spanish, for a person: what a chat shows. */
  text: string;
  space: AlertSpace | null;
  details: unknown;
}

const bodyOf = ({ id, kind, createdAt, details, space, ...actor }: StoredAlert): WebhookBody => ({
  id,
  kind,
  createdAt: createdAt.toISOString(),
  text: alertText({ kind, details, space, ...actor }),
  space,
  details,
});

/** The address of ALERT_WEBHOOK_URL: undefined when it is not set, null when it is not one the API can call. */
export function webhookUrl(env: NodeJS.ProcessEnv): URL | null | undefined {
  const raw = env.ALERT_WEBHOOK_URL?.trim();
  if (!raw) return undefined;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  // A user and a password in it would not be sent.
  return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
}

/**
 * Sends each alert to ALERT_WEBHOOK_URL, when there is one (docs/multi-tenant.md 10.9): one after another, in the
 * background and through the guard of the addresses (`guardedFetch`), with a few tries. Nobody waits for
 * it, and what it cannot send is said in the log, without the address: a webhook has its secret in it.
 */
@Injectable()
export class AlertWebhook implements OnApplicationShutdown {
  private readonly logger = new Logger(AlertWebhook.name);
  // Read once ConfigModule has loaded the .env files, which it does before any provider is created.
  private readonly url = webhookUrl(process.env) ?? null;

  /** The last of the alerts to send, each after the one before. */
  private last: Promise<void> = Promise.resolve();
  private waiting = 0;
  private stopping = false;

  /** The failures the log has not said yet, and when it last said one. */
  private unreported = 0;
  private reportedAt = -Infinity;

  /** Set by the tests. */
  post: Send = guardedFetch(undefined, WEBHOOK_SERVER);
  pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

  send(alert: StoredAlert): void {
    if (!this.url) return;
    if (this.waiting >= (alert.kind.startsWith(LOGIN_KINDS) ? MAX_WAITING_LOGINS : MAX_WAITING)) {
      this.failed(`ya hay ${this.waiting} alertas esperando`);
      return;
    }
    const body = JSON.stringify(bodyOf(alert));
    this.waiting++;
    this.last = this.last.then(() => this.deliver(this.url!, body)).finally(() => this.waiting--);
  }

  /** The alerts still waiting get one try each, and a moment for them all. */
  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.last, new Promise<void>((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))]);
    clearTimeout(timer);
    if (this.waiting > 0) this.logger.warn(`El API se detiene sin enviar ${this.waiting} alertas al webhook: están en la consola.`);
  }

  /** Tries until it is sent, or there is no use in going on. Never fails. */
  private async deliver(url: URL, body: string): Promise<void> {
    for (let tries = 0; ; tries++) {
      const { problem, again } = await this.attempt(url, body);
      if (!problem) return;
      const wait = RETRY_MS.at(tries);
      if (!again || wait === undefined || this.stopping) return this.failed(problem);
      await this.pause(wait);
    }
  }

  private async attempt(url: URL, body: string): Promise<{ problem: string | null; again: boolean }> {
    try {
      const answer = await this.post(url.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'soporte' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // Read and dropped, which ends the connection.
      await answer.text().catch(() => undefined);
      if (answer.status >= 200 && answer.status < 300) return { problem: null, again: false };
      // A 4xx says that it would refuse the same request again, except these two.
      return { problem: `respondió ${answer.status}`, again: answer.status >= 500 || answer.status === 408 || answer.status === 429 };
    } catch (error) {
      if (error instanceof RefusedAddressError) return { problem: error.message, again: false };
      return { problem: reasonOf(error), again: true };
    }
  }

  /** Says in the log that an alert was not sent: the first time at once, then once a minute at most, with how many. */
  private failed(problem: string): void {
    this.unreported++;
    const now = Date.now();
    if (now - this.reportedAt < REPORT_EVERY_MS) return;
    const others = this.unreported - 1;
    this.logger.warn(
      `No se pudo enviar una alerta al webhook de ALERT_WEBHOOK_URL: ${problem}${others > 0 ? ` (y otras ${others} desde el último aviso)` : ''}. La alerta está en la consola.`,
    );
    this.reportedAt = now;
    this.unreported = 0;
  }
}

/** What went wrong, by its code: the message of some errors has the address. */
function reasonOf(error: unknown): string {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  if (name === 'TimeoutError') return 'no respondió a tiempo';
  return typeof code === 'string' ? `no se pudo conectar (${code})` : 'no se pudo conectar';
}
