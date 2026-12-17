import type { AuthUser } from '../common/auth';
import type { SpaceSummary } from '../spaces/access';

// What the routes of the session answer, in one place: web/src/app/core/api.ts has the same shapes.

export type { SpaceSummary };

/** The user of the session, where they work and what they may do there, as `GET /auth/me` and `POST /auth/space` answer them. */
export interface SessionUserAnswer extends AuthUser {
  /** Whether the installation has more than one space that is not deleted: then the web writes the space in its addresses. */
  multiSpace: boolean;
}

/** What opening a session answers: the login, and the exchange of a token for the cookie (`POST /auth/session`). */
export interface SessionAnswer {
  /** Only for who is not the web (`X-Soporte-Client: web`), which gets the session in its cookie. */
  token?: string;
  user: AuthUser;
  /** The same as `user.space`: null while the user has to choose one. */
  space: AuthUser['space'];
  /** The ones to choose from, only when `space` is null. */
  spaces?: SpaceSummary[];
  multiSpace: boolean;
  /** Whether `space` is the default one of the installation: the MCP server gives the style guide of its team only there (docs/multi-tenant.md, Q11). */
  defaultSpace: boolean;
}

/** What a change of the own password answers: the new token of the session, only for who is not the web. */
export interface PasswordAnswer {
  token?: string;
}
