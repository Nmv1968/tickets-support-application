import { allowedHosts, isInternalUrl } from '../ai/guarded-fetch';
import { ALERT_ENV, alertEnvValue } from '../alerts/alert-settings';
import type { AlertVariable } from '../alerts/alert-settings';
import { webhookUrl } from '../alerts/alert-webhook';
import { DEFAULT_MAX_STREAMS, maxStreamsValue } from '../events/open-streams';
import { seededUsernames } from '../users/credentials';
import { MIN_PASSWORD_LENGTH, weakPassword } from '../users/passwords';
import { MIN_SECRET_LENGTH, PLACEHOLDER } from './secret-rules';
import { DEFAULT_TOKEN_LIFETIME, tokenLifetimeSeconds } from './session-token';
import { THROTTLE_ENV, throttleEnvValue } from './throttle';
import type { ThrottleVariable } from './throttle';

/** Characters each of `REQUIRED` needs at least (secret-rules.ts). */
export { MIN_SECRET_LENGTH };

/** Login tokens are signed with the first; the stored AI keys are encrypted with the second. */
const REQUIRED = ['JWT_SECRET', 'APP_SECRET'];

/**
 * Must not keep the value everyone can read in .env.example. The two passwords are here
 * because the API creates a user that can log in with each of them (see SeedService).
 */
const NO_PLACEHOLDER = [...REQUIRED, 'ADMIN_PASSWORD', 'MCP_PASSWORD'];

export interface EnvProblems {
  /** The API must not start with any of these. */
  errors: string[];
  warnings: string[];
}

/**
 * Looked at once, before the application is created, so a deployment with a missing or
 * copied-as-is secret stops with a message instead of failing at the first login or the
 * first AI key saved. In development the placeholder is tolerated: it only warns.
 */
export function checkEnv(env: NodeJS.ProcessEnv): EnvProblems {
  const errors: string[] = [];
  const warnings: string[] = [];

  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length) {
    errors.push(`Falta definir ${missing.join(' y ')} en el archivo .env. Usa una cadena larga y aleatoria.`);
  }

  const placeholders = NO_PLACEHOLDER.filter((name) => env[name]?.trim() === PLACEHOLDER);
  if (placeholders.length) {
    const found = `Con el valor de ejemplo "${PLACEHOLDER}" de .env.example: ${placeholders.join(', ')}.`;
    if (env.NODE_ENV === 'production') errors.push(`${found} Cambia cada valor en el archivo .env.`);
    else warnings.push(`${found} En producción la API no inicia con ese valor.`);
  }

  // The missing ones and the example values have their own message above.
  const short = REQUIRED.filter((name) => {
    const value = env[name]?.trim();
    return !!value && value !== PLACEHOLDER && value.length < MIN_SECRET_LENGTH;
  });
  if (short.length) {
    const found = `Con menos de ${MIN_SECRET_LENGTH} caracteres en el archivo .env: ${short.join(' y ')}. Usa una cadena larga y aleatoria, como la que da "openssl rand -hex 32".`;
    if (env.NODE_ENV === 'production') errors.push(found);
    else warnings.push(`${found} En producción la API no inicia así.`);
  }

  // What the screens refuse as a new password. Only a warning: the installations of before start as they did.
  const { assistant, admin } = seededUsernames(env);
  const weak = Object.entries({ ADMIN_PASSWORD: admin, MCP_PASSWORD: assistant })
    .filter(([name, username]) => {
      const password = env[name]?.trim();
      return !!password && password !== PLACEHOLDER && (password.length < MIN_PASSWORD_LENGTH || weakPassword(password, username) !== null);
    })
    .map(([name]) => name);
  if (weak.length) {
    warnings.push(
      `Fácil de adivinar en el archivo .env: ${weak.join(' y ')}. Tiene menos de ${MIN_PASSWORD_LENGTH} caracteres, es de las contraseñas más usadas o es igual a su nombre de usuario. La API inicia igual; si ese usuario todavía la usa, cámbiala.`,
    );
  }

  // A typo must not leave the sessions without an end, or make them last a few milliseconds.
  if (tokenLifetimeSeconds(env) === null) {
    errors.push(
      `Corrige JWT_EXPIRES_IN en el archivo .env: debe ser un número entero seguido de s, m, h o d (segundos, minutos, horas o días), como 12h u 8h; sin definirla, vale ${DEFAULT_TOKEN_LIFETIME}.`,
    );
  }

  // The start-up makes the assistant user an agent and looks for the superadmin in the first user (see
  // SeedService): one user cannot be both, and each start would undo the other half.
  if (env.MCP_PASSWORD && assistant === admin) {
    errors.push(
      `MCP_USERNAME y ADMIN_USERNAME son el mismo usuario ("${assistant}") en el archivo .env. El del asistente es un agente y el ` +
        'inicial un superadministrador: usa un nombre distinto para cada uno.',
    );
  }

  // A typo here must not leave the API without its limits, or with the wrong address for each client.
  for (const name of Object.keys(THROTTLE_ENV) as ThrottleVariable[]) {
    if (throttleEnvValue(env, name) === null) {
      const { fallback, min } = THROTTLE_ENV[name];
      errors.push(`Corrige ${name} en el archivo .env: debe ser un número entero de ${min} o más (sin definirla, vale ${fallback}).`);
    }
  }
  if (maxStreamsValue(env) === null) {
    errors.push(`Corrige EVENTS_MAX_STREAMS en el archivo .env: debe ser un número entero de 1 o más (sin definirla, vale ${DEFAULT_MAX_STREAMS}).`);
  }

  for (const name of Object.keys(ALERT_ENV) as AlertVariable[]) {
    if (alertEnvValue(env, name) === null) {
      const { fallback, min } = ALERT_ENV[name];
      errors.push(`Corrige ${name} en el archivo .env: debe ser un número entero de ${min} o más (sin definirla, vale ${fallback}).`);
    }
  }

  // Never with its value: the address of a webhook has a secret in it.
  const webhook = webhookUrl(env);
  if (webhook === null) {
    errors.push('Corrige ALERT_WEBHOOK_URL en el archivo .env: debe ser una dirección completa, que empiece con https:// o http://, sin usuario ni contraseña.');
  } else if (webhook && isInternalUrl(webhook, 'ALERT_WEBHOOK_ALLOWED_HOSTS', env)) {
    warnings.push(
      'ALERT_WEBHOOK_URL es de la red interna del servidor, y las alertas no se van a enviar: si es ahí donde van, agrega ese servidor a ALERT_WEBHOOK_ALLOWED_HOSTS en el archivo .env.',
    );
  }
  // Nor with what is wrong here, for the same reason: what somebody pastes by mistake is that address.
  if (allowedHosts(env, 'ALERT_WEBHOOK_ALLOWED_HOSTS').invalid.length) {
    errors.push(
      'Corrige ALERT_WEBHOOK_ALLOWED_HOSTS en el archivo .env: tiene algo que no es un nombre ni una dirección IP, y que no se repite aquí porque puede llevar una clave. ' +
        'Escribe cada servidor con su puerto y sin http:// ni ruta, como avisos.interna:8080.',
    );
  }

  // It would let nothing through, and the AI of that host would fail with no hint of why.
  const { invalid } = allowedHosts(env);
  if (invalid.length) {
    errors.push(
      `Corrige AI_ALLOWED_HOSTS en el archivo .env, con lo que no es un nombre ni una dirección IP: ${invalid.join(', ')}. Escribe cada servidor con su puerto y sin http:// ni ruta, como host.docker.internal:11434.`,
    );
  }

  return { errors, warnings };
}
