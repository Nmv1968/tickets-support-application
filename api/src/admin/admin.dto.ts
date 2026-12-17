import { SpaceStatus } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { MAX_ID } from '../common/id.pipe';
import { STORABLE, notStorable } from '../common/validation';
import { MAX_PASSPHRASE_LENGTH } from '../spaces/export/passphrase';
import type { UserAction } from '../spaces/import/import-plan';
import { MIN_PASSWORD_LENGTH, SHORT_PASSWORD } from '../users/passwords';
import { NO_ROLE, USERNAME, USERNAME_RULE } from '../users/users.service';

// What the routes of the console take and answer (docs/multi-tenant.md, phase 3), in one place: the web
// has the same shapes. A date goes as JSON writes it: a text in ISO 8601. The classes are the bodies, with
// their rules; a null in an optional field counts as not sent. The interfaces are the answers.

const NAME_TEXT = notStorable('El nombre');

// The spaces.

/** What a slug is made of. It goes in the addresses of the web, in `X-Space` and in the .env of the MCP server. */
export const SLUG = /^(?=.{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SLUG_RULE = {
  message: 'El identificador del espacio debe tener de 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos, como «equipo-norte»',
};

const NO_SPACE = { message: 'El espacio no existe' };
const NO_USER = { message: 'El usuario no existe' };

/** What a space may be changed to from the console. The third status, `IMPORTING`, is only of the import that fills it. */
const CHOSEN_STATUS = [SpaceStatus.ACTIVE, SpaceStatus.SUSPENDED];

/** A space, for the superadmins: `GET /admin/spaces` has every one, and each change of one answers it. */
export interface AdminSpaceDto {
  id: number;
  slug: string;
  name: string;
  /** `IMPORTING` while an import fills it: it is in the list, and nothing of it can be changed until then. */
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
  @Matches(SLUG, SLUG_RULE)
  slug!: string;

  @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name!: string;
}

/** `PATCH /admin/spaces/:id`: what is sent, the other stays. */
export class UpdateSpaceDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name?: string;

  @IsOptional()
  @IsIn(CHOSEN_STATUS, { message: 'El estado del espacio debe ser ACTIVE (activo) o SUSPENDED (suspendido)' })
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

// The export and the import of a space (docs/multi-tenant.md 6.2). Their answers are where each thing is done:
// `ExportJob` (spaces/export/space-exports.ts), `ImportJob` (spaces/import/space-imports.ts), `ImportUpload`
// (spaces/import/import-uploads.ts) and `ServerFile` (spaces/import/import-folder.ts).

/** `POST /admin/exports`. */
export class StartExportDto {
  @IsInt() @Min(1, NO_SPACE) @Max(MAX_ID, NO_SPACE) spaceId!: number;

  /** Encrypts the package. With the rules of a new password (`refuseWeakPassphrase`). Left out, it goes in the clear. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(MAX_PASSPHRASE_LENGTH) passphrase?: string;

  /** The hashes of the passwords of its users go too: only in an encrypted one. */
  @IsOptional() @IsBoolean() passwords?: boolean;
}

/** `POST /admin/imports`: the file to read, one of the two. */
export class OpenImportDto {
  /** One that was uploaded whole (`ImportUpload`). */
  @IsOptional() @IsString() @MaxLength(100) uploadId?: string;

  /** The name of one of the folder of the server (`ServerFile`). */
  @IsOptional() @IsString() @MaxLength(255) file?: string;

  /** Of an encrypted package, when it is known beforehand: it is asked for otherwise (`PassphraseDto`). */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(MAX_PASSPHRASE_LENGTH) passphrase?: string;
}

/** `POST /admin/imports/:id/passphrase`. */
export class PassphraseDto {
  @IsString() @MinLength(1) @MaxLength(MAX_PASSPHRASE_LENGTH) passphrase!: string;
}

/** `POST /admin/imports/uploads`. */
export class NewUploadDto {
  @IsString() @MinLength(1) @MaxLength(255) @Matches(STORABLE, notStorable('El nombre del archivo')) name!: string;

  /** In bytes. */
  @IsInt() @Min(1, { message: 'El archivo está vacío' }) @Max(Number.MAX_SAFE_INTEGER) size!: number;
}

const USER_ACTIONS: readonly UserAction[] = ['create', 'link', 'createInactive'];

/** What is done with a user of the file (`UserAnswer`). */
export class ImportUserDto {
  @IsInt() sourceId!: number;

  @IsIn(USER_ACTIONS, { message: 'Lo que se hace con un usuario debe ser create (crear), link (vincular) o createInactive (crear inactivo)' })
  action!: UserAction;

  /** Of an account that is made. Its rules are said with the name of who it is for (`ImportPlanner`). */
  @IsOptional() @IsString() @MaxLength(100) username?: string | null;

  /** The account of this installation, for `link`. */
  @IsOptional() @IsInt() @Min(1, NO_USER) @Max(MAX_ID, NO_USER) userId?: number | null;
}

/** `POST /admin/imports/:id/start` (`ImportAnswers`). */
export class StartImportDto {
  @IsString() @Matches(SLUG, SLUG_RULE) slug!: string;
  @IsString() @MinLength(1) @MaxLength(80) @Matches(STORABLE, NAME_TEXT) name!: string;

  /** One for each user of the preview. As many as fit in the body, which is larger than the others (`configureApp`). */
  @IsArray() @ValidateNested({ each: true }) @Type(() => ImportUserDto) users!: ImportUserDto[];

  /** Null: the new space has no assistant. */
  @ValidateIf((_, value) => value !== null) @IsInt() assistantSourceId!: number | null;
}
