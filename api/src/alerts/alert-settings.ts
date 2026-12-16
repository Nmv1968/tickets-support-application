/**
 * When the failed logins are an alert (docs/multi-tenant.md 10.9), from the .env: how many of one user, or
 * from one address, in how long. A space changes none of them, nor turns its alerts off.
 */
export const ALERT_ENV = {
  ALERT_USER_FAILURES: { fallback: 10, min: 1 },
  ALERT_ADDRESS_FAILURES: { fallback: 10, min: 1 },
  /** Also the time without another alert of the same user, address or entry. */
  ALERT_WINDOW_MINUTES: { fallback: 15, min: 1 },
} as const;

export type AlertVariable = keyof typeof ALERT_ENV;

/** The value of the variable: its default when it is unset or empty, and null for anything that is not a whole number of its range. */
export function alertEnvValue(env: NodeJS.ProcessEnv, name: AlertVariable): number | null {
  const { fallback, min } = ALERT_ENV[name];
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

export interface AlertSettings {
  userFailures: number;
  addressFailures: number;
  minutes: number;
}

/** A value that `checkEnv` would refuse as the API starts counts as not set. */
export function alertSettings(env: NodeJS.ProcessEnv): AlertSettings {
  const read = (name: AlertVariable): number => alertEnvValue(env, name) ?? ALERT_ENV[name].fallback;
  return { userFailures: read('ALERT_USER_FAILURES'), addressFailures: read('ALERT_ADDRESS_FAILURES'), minutes: read('ALERT_WINDOW_MINUTES') };
}
