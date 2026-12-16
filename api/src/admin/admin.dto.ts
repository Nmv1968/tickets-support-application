import { SpaceStatus } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { MAX_ID } from '../common/id.pipe';
import { STORABLE, notStorable } from '../common/validation';
import { MIN_PASSWORD_LENGTH, SHORT_PASSWORD } from '../users/passwords';
import { NO_ROLE, USERNAME, USERNAME_RULE } from '../users/users.service';

// What the routes of the console take and answer (docs/multi-tenant.md, phase 3), in one place: the web
// has the same shapes. A date goes as JSON writes it: a text in ISO 8601. The classes are the bodies, with
// their rules; a null in an optional field counts as not sent. The interfaces are the answers.

const NAME_TEXT = notStorable('El nombre');

// The spaces.

/** What a slug is made of. It goes in the addresses of the web, in `X-Space` and in the .env of the MCP server. */
const SLUG = /^(?=.{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

const NO_SPACE = { message: 'El espacio no existe' };

/** A space, for the superadmins: `GET /admin/spaces` has every one, and each change of one answers it. */
export interface AdminSpaceDto {
  id: number;
  slug: string;
  name: string;
  status: SpaceStatus;
  createdAt: Date;
  suspendedAt: Date | null;
  /** The default space: it can be neither suspended nor deleted until another one is. */
  isDefault: boolean;
  /** It was deleted, and what it had is being taken out: it is nobody's any more, and its slug is still taken. Once it is gone, so is it from the list. */
  deleting: boolean;
  /** Who is in it, as Usuarios shows them: the deactivated ones and its assistant too. */
  members: number;
  /** Every case, the archived ones too. */
  cases: number;
}

/** `POST /admin/spaces`. */
export class CreateSpaceDto {
  /** Never changes once the space is made (docs/multi-tenant.md, Q7). */
  @IsString()
  @Matches(SLUG, {
    message: 'El identificador del espacio debe tener de 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos, como «equipo-norte»',
  })
  slug!: string;

  @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name!: string;
}

/** `PATCH /admin/spaces/:id`: what is sent, the other stays. */
export class UpdateSpaceDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name?: string;

  @IsOptional()
  @IsEnum(SpaceStatus, { message: 'El estado del espacio debe ser ACTIVE (activo) o SUSPENDED (suspendido)' })
  status?: SpaceStatus;
}

/** `DELETE /admin/spaces/:id`. */
export class DeleteSpaceDto {
  /** The name of the space, as it is written: whoever deletes it says which one. */
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
}

/** `PUT /admin/default-space`. */
export class DefaultSpaceDto {
  @IsInt() @Min(1, NO_SPACE) @Max(MAX_ID, NO_SPACE) spaceId!: number;
}

/** A role of a space, for whoever puts a user in it: `GET /admin/spaces/:id/roles`. */
export interface AdminRoleDto {
  id: number;
  name: string;
  /** Which of the two roles every space has, null for one the team made. */
  systemKey: SystemRole | null;
}

/** `PUT /admin/spaces/:id/members/:userId`. */
export class MemberDto {
  /** A role of that space (`AdminRoleDto`). */
  @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId!: number;
}

// The users of the installation.

/** A space a user is in, and what they are there. */
export interface AdminMembershipDto {
  space: { id: number; slug: string; name: string; status: SpaceStatus };
  role: AdminRoleDto;
  /** False: an administrator of that space deactivated them there. */
  active: boolean;
}

/** A user of the installation, for the superadmins. */
export interface AdminUserDto {
  id: number;
  username: string;
  name: string;
  /** False: out of every space (`User.active`). */
  active: boolean;
  /** False for a user without a password, until someone sets one. */
  canLogin: boolean;
  superadmin: boolean;
  /** The user of the MCP server of a space. */
  assistant: boolean;
  /** They have the password the console gave them, and have not changed it yet. */
  mustChangePassword: boolean;
  createdAt: Date;
  /** The spaces they are in, by name. Neither the ones they were taken out of nor the ones being deleted. */
  memberships: AdminMembershipDto[];
}

/** `GET /admin/users?q=&page=&pageSize=`: the ones whose username or name has the text `q`, by name. Every one without it. */
export interface AdminUsersPage {
  items: AdminUserDto[];
  /** How many there are in every page. */
  total: number;
  page: number;
  pageSize: number;
}

/** The first space of a new user, and the role they get there. */
export class NewMembershipDto extends MemberDto {
  @IsInt() @Min(1, NO_SPACE) @Max(MAX_ID, NO_SPACE) spaceId!: number;
}

/** `POST /admin/users`. They have to change that password the first time they log in. */
export class CreateAdminUserDto {
  @IsString() @Matches(USERNAME, USERNAME_RULE) username!: string;
  @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name!: string;
  @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) password!: string;
  @IsOptional() @IsBoolean() superadmin?: boolean;
  /** Left out, they are in no space: only a superadmin can log in so. `@ValidateNested` alone takes a list too. */
  @IsOptional() @IsObject() @ValidateNested() @Type(() => NewMembershipDto) membership?: NewMembershipDto;
}

/** `PATCH /admin/users/:id`: what is sent, the rest stays. */
export class UpdateAdminUserDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsBoolean() superadmin?: boolean;
}

/** `POST /admin/users/:id/password`. */
export class AdminPasswordDto {
  @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) password!: string;
}

// The assistants: the user the MCP server of each space logs in with.

/** A space and its assistant: `GET /admin/assistants` has one for each space that is not deleted. */
export interface AdminAssistantDto {
  space: { id: number; slug: string; name: string; status: SpaceStatus; isDefault: boolean };
  /** The one of MCP_USERNAME and MCP_PASSWORD, which the API prepares each time it starts: nothing to make nor to change here. */
  fromEnv: boolean;
  /** Null: the space has none, or the one it had was deactivated or taken out. */
  assistant: { id: number; username: string; name: string } | null;
  /** The username to propose for a new one, which nobody has. */
  suggestedUsername: string;
}

/** `POST /admin/spaces/:id/assistant`. Left out, the username is `suggestedUsername`. */
export class CreateAssistantDto {
  @IsOptional() @IsString() @Matches(USERNAME, USERNAME_RULE) username?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name?: string;
}

/**
 * What making the assistant of a space, or giving it another password (`POST
 * /admin/spaces/:id/assistant/password`), answers. The one time anybody sees the password: the API keeps
 * only its hash. With it the web makes the file `soporte-<space>.env`.
 */
export interface AssistantCredentialsDto {
  assistant: AdminAssistantDto;
  credentials: {
    /** MCP_USERNAME. */
    username: string;
    /** MCP_PASSWORD. */
    password: string;
    /** MCP_SPACE: the slug. */
    space: string;
  };
}
