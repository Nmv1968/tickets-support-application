-- The space of a new row comes from the space it is written in (docs/multi-tenant.md, phase 1C, 2 and
-- 3.4). The API names that space for each transaction in the setting app.space_id, with
-- set_config(..., true), which lasts until the transaction ends; the default of "spaceId" in the 14
-- tables of a space reads it. Until now it was 1, the space 20261209120000_spaces made.
--
-- It fails closed: written where no space was set, the default is NULL and the NOT NULL of the column
-- refuses the row (P2011 through Prisma, 23502 in SQL). A write that does not know its space never
-- lands in space 1.
--
-- NULLIF: after a transaction that set app.space_id ends, its connection reads the setting as '', not
-- as NULL (docs/multi-tenant-spikes.md, S4), and ''::integer would fail with another error than the
-- NOT NULL one.
--
-- Only the default changes. The rows that exist keep their space, and no row is written again.
-- A nested create of Prisma (the notes of a new case) does not use the default either: the key of two
-- columns (ticketId, spaceId) gives each child the space of its parent (S2).
--
-- PostgreSQL stores this expression as
--   (NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer
-- and schema.prisma has to say it that way, byte for byte, or `prisma migrate diff` finds a
-- difference (S3). api/src/database/guc-defaults.db-spec.ts checks the 14 tables.
ALTER TABLE "Assignee" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "TicketAssignee" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "Company" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "SupportType" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "TicketSupportType" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "SystemModule" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "SlaPolicy" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "Ticket" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "TicketNote" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "Attachment" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "TicketHistory" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "Setting" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "UserPreference" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
ALTER TABLE "AiProviderConfig" ALTER COLUMN "spaceId" SET DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer;
