import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Post, Req, Res, UseFilters } from '@nestjs/common';
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { Request, Response } from 'express';
import { CurrentSession, CurrentUser, NoSpace, Public } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { isWebClient, requireOwnSite } from '../common/own-site';
import { RetryAfterFilter } from '../common/retry-after';
import { clearSessionCookie, sessionCookieName, setSessionCookie } from '../common/session-cookie';
import type { RequestSession } from '../common/session-token';
import { trustedProxyHops } from '../common/throttle';
import { MIN_PASSWORD_LENGTH, SHORT_PASSWORD } from '../users/passwords';
import { AuthService } from './auth.service';
import type { OpenSession } from './auth.service';
import type { PasswordAnswer, SessionAnswer, SessionUserAnswer, SpaceSummary } from './session.dto';

/** A text PostgreSQL can hold: without the NUL character nor half of a surrogate pair, with which the query of the user fails. */
const STORABLE = /^[^\0\p{Cs}]*$/u;

const SPACE_TEXT = { message: 'El espacio tiene caracteres que no se admiten' };

class LoginDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  @Matches(STORABLE, { message: 'El usuario tiene caracteres que no se admiten' })
  username!: string;

  @IsString() @MinLength(1) @MaxLength(200) password!: string;

  /** The slug of the space to go in to, for who is in several and cannot choose one later. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) @Matches(STORABLE, SPACE_TEXT) space?: string;
}

class SpaceDto {
  @IsString() @MinLength(1) @MaxLength(100) @Matches(STORABLE, SPACE_TEXT) slug!: string;
}

class ChangePasswordDto {
  @IsString() @MinLength(1) @MaxLength(200) current!: string;
  @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) next!: string;
}

/**
 * The session: opening it, the space it works in, and ending it. The web (`X-Soporte-Client: web`) keeps
 * it in a cookie that no script reads (docs/multi-tenant.md 10.2), and its answers never carry the
 * token; any other client gets the token in the answer, for `Authorization: Bearer`, and no cookie.
 *
 * Each 429 of these routes says in `Retry-After` how long is left (`TooManyAttemptsException`).
 */
@UseFilters(RetryAfterFilter)
@Controller('auth')
export class AuthController {
  // Read once ConfigModule has loaded the .env files, which it does before any controller is created.
  private readonly cookie = sessionCookieName(process.env);
  private readonly proxies = trustedProxyHops(process.env);

  constructor(private readonly auth: AuthService) {}

  /** `ip` is the address of the client that `trust proxy` gives (see `configureApp`). */
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Ip() ip: string | undefined, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<SessionAnswer> {
    return this.answer(await this.auth.login(dto, ip), req, res);
  }

  /**
   * The session of the token the request comes with, as a login answers it. The web of before kept the
   * token itself: it sends it here once, and goes on with the same session in the cookie, until it
   * expires when it was going to.
   */
  @NoSpace()
  @Post('session')
  @HttpCode(HttpStatus.OK)
  async session(
    @CurrentUser() user: AuthUser,
    @CurrentSession() session: RequestSession,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionAnswer> {
    return this.answer(await this.auth.opened(user, session), req, res);
  }

  /**
   * Ends the session of this browser: takes the cookie out of it. Public, as a session that is already
   * over has a cookie to take out too. The sessions of the user everywhere end with a change of password.
   */
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): void {
    // Another site must not be able to close it either.
    requireOwnSite(req, this.proxies);
    clearSessionCookie(req, res, this.cookie);
  }

  /** The user of the session as stored now, with their space and permissions: the web asks for it to know what to show. */
  @NoSpace()
  @Get('me')
  me(@CurrentUser() user: AuthUser): Promise<SessionUserAnswer> {
    return this.auth.describe(user);
  }

  /** The spaces the user of the session may choose from. */
  @NoSpace()
  @Get('spaces')
  spaces(@CurrentUser() user: AuthUser): Promise<SpaceSummary[]> {
    return this.auth.spaces(user);
  }

  /** Goes in to a space: the user of the session there, or the 404 of one that is not there for them. The requests that follow name it in `X-Space`. */
  @NoSpace()
  @Post('space')
  @HttpCode(HttpStatus.OK)
  enter(@CurrentSession() session: RequestSession, @Body() dto: SpaceDto): Promise<SessionUserAnswer> {
    return this.auth.enter(session, dto.slug);
  }

  /** Changes the password of the session's user, and gives the new token the session goes on with. */
  @NoSpace()
  @Post('password')
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Ip() ip: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PasswordAnswer> {
    return this.give(await this.auth.changePassword(user, dto.current, dto.next, ip), req, res);
  }

  private answer({ session, answer }: OpenSession, req: Request, res: Response): SessionAnswer {
    return { ...this.give(session, req, res), ...answer };
  }

  /** Gives the session to who asked for it: in the cookie to the web, and to the others in what the answer gets from here. */
  private give(session: RequestSession, req: Request, res: Response): { token?: string } {
    if (!isWebClient(req)) return { token: session.token };
    setSessionCookie(req, res, this.cookie, session);
    return {};
  }
}
