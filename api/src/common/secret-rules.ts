// What a secret of the .env must be in production. Apart from env-check.ts, which applies it to the
// variables of the API, so that db-roles.ts, which runs before the API and loads nothing of Nest,
// applies the same rules to the password of the role of the database.

/** Value every secret has in .env.example. */
export const PLACEHOLDER = 'change-me';

/**
 * Characters a secret needs at least. Whoever knows JWT_SECRET signs a token for any user, an
 * administrator among them; a short one can be guessed from a single token of the app.
 */
export const MIN_SECRET_LENGTH = 32;
