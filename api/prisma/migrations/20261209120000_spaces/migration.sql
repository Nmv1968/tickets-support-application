-- Spaces (docs/multi-tenant.md, phase 1B and 6.1, step 1). Every row of a team's data gets the space
-- it belongs to, and the installation gets one space, "Espacio 1", that all the existing data goes
-- to. Nothing a person sees changes: there is one space, and the code of each case stays the same.
--
-- The tables of a space are the 14 of the team's data: Assignee, TicketAssignee, Company,
-- SupportType, TicketSupportType, SystemModule, SlaPolicy, Ticket, TicketNote, Attachment,
-- TicketHistory, Setting, UserPreference and AiProviderConfig. Users stay global.
--
-- What schema.prisma cannot say, and so `prisma migrate diff` does not compare, lives only here and
-- is checked by api/src/database/spaces.db-spec.ts: the trigger that keeps "spaceId" from changing,
-- and the NULLS NOT DISTINCT of the unique index of the modules.

-- 1. The spaces, and the settings of the whole installation.
CREATE TYPE "SpaceStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

CREATE TABLE "Space" (
    "id" SERIAL NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "SpaceStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastTicketNumber" INTEGER,
    "logoHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "suspendedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Space_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Space_slug_key" ON "Space"("slug");
CREATE INDEX "Space_logoHash_idx" ON "Space"("logoHash");

CREATE TABLE "InstanceSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "InstanceSetting_pkey" PRIMARY KEY ("key")
);

-- Space 1 numbers its cases by id ("lastTicketNumber" null, docs/multi-tenant.md 3.9), so the code
-- of each case stays the one it had. It is the default space: the one the API works in until there
-- are more. Its logo hash is filled in by the API when it starts, not here.
INSERT INTO "Space" ("id", "slug", "name", "lastTicketNumber") VALUES (1, 'espacio-1', 'Espacio 1', NULL);
INSERT INTO "InstanceSetting" ("key", "value") VALUES ('defaultSpaceId', '1'::jsonb);

-- The id given above did not move the sequence: the next space must not take it.
SELECT setval(pg_get_serial_sequence('"Space"', 'id'), (SELECT MAX("id") FROM "Space"));

-- 2. The space of every row. With a constant default, adding the column changes no row on disk
-- (PostgreSQL 11 and later): each existing row reads as space 1. The default stays 1 until phase 1C
-- takes it from the space of the request.
ALTER TABLE "Assignee" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "TicketAssignee" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Company" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "SupportType" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "TicketSupportType" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "SystemModule" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "SlaPolicy" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Ticket" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "TicketNote" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Attachment" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "TicketHistory" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Setting" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "UserPreference" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "AiProviderConfig" ADD COLUMN "spaceId" INTEGER NOT NULL DEFAULT 1;

-- A space with data is never deleted from under it.
ALTER TABLE "Assignee" ADD CONSTRAINT "Assignee_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketAssignee" ADD CONSTRAINT "TicketAssignee_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Company" ADD CONSTRAINT "Company_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupportType" ADD CONSTRAINT "SupportType_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketSupportType" ADD CONSTRAINT "TicketSupportType_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SystemModule" ADD CONSTRAINT "SystemModule_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SlaPolicy" ADD CONSTRAINT "SlaPolicy_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketNote" ADD CONSTRAINT "TicketNote_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketHistory" ADD CONSTRAINT "TicketHistory_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Setting" ADD CONSTRAINT "Setting_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UserPreference" ADD CONSTRAINT "UserPreference_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AiProviderConfig" ADD CONSTRAINT "AiProviderConfig_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. The number of each case, what its code is made of (SOP-00012). Each space numbers its own
-- cases. Space 1 numbers them by id, so every existing case gets its id as its number and keeps its
-- code; a new case gets the id the sequence gives it as its number too (docs/multi-tenant.md 3.9).
-- No default: the API gives every new case its number in the transaction that creates it.
--
-- Giving every case its number writes each row of the table again, and with it each of its
-- indexes. The ones that move to the space go first, and their new versions are built after, once.
DROP INDEX "Ticket_status_idx";
DROP INDEX "Ticket_date_idx";
DROP INDEX "Ticket_dueAt_idx";
DROP INDEX "Ticket_lastActivityAt_idx";
DROP INDEX "Ticket_promisedDate_idx";
DROP INDEX "Ticket_archivedAt_idx";

ALTER TABLE "Ticket" ADD COLUMN "number" INTEGER;
UPDATE "Ticket" SET "number" = "id";
ALTER TABLE "Ticket" ALTER COLUMN "number" SET NOT NULL;

CREATE UNIQUE INDEX "Ticket_spaceId_number_key" ON "Ticket"("spaceId", "number");

-- The lists, the exports and the bell filter and order the cases of one space by these columns.
CREATE INDEX "Ticket_spaceId_status_idx" ON "Ticket"("spaceId", "status");
CREATE INDEX "Ticket_spaceId_date_idx" ON "Ticket"("spaceId", "date");
CREATE INDEX "Ticket_spaceId_dueAt_idx" ON "Ticket"("spaceId", "dueAt");
CREATE INDEX "Ticket_spaceId_lastActivityAt_idx" ON "Ticket"("spaceId", "lastActivityAt");
CREATE INDEX "Ticket_spaceId_promisedDate_idx" ON "Ticket"("spaceId", "promisedDate");
CREATE INDEX "Ticket_spaceId_archivedAt_idx" ON "Ticket"("spaceId", "archivedAt");

-- 4. Keys that were unique in the installation become unique in each space: one row per key in
-- each space for the settings, the SLA, the AI providers and the preferences of each user; one
-- name per catalog in each space.
ALTER TABLE "Setting" DROP CONSTRAINT "Setting_pkey",
ADD CONSTRAINT "Setting_pkey" PRIMARY KEY ("spaceId", "key");

ALTER TABLE "SlaPolicy" DROP CONSTRAINT "SlaPolicy_pkey",
ADD CONSTRAINT "SlaPolicy_pkey" PRIMARY KEY ("spaceId", "priority");

ALTER TABLE "AiProviderConfig" DROP CONSTRAINT "AiProviderConfig_pkey",
ADD CONSTRAINT "AiProviderConfig_pkey" PRIMARY KEY ("spaceId", "provider");

ALTER TABLE "UserPreference" DROP CONSTRAINT "UserPreference_pkey",
ADD CONSTRAINT "UserPreference_pkey" PRIMARY KEY ("userId", "spaceId", "key");

DROP INDEX "Company_sortKey_key";
CREATE UNIQUE INDEX "Company_spaceId_sortKey_key" ON "Company"("spaceId", "sortKey");

DROP INDEX "Assignee_nameKey_key";
CREATE UNIQUE INDEX "Assignee_spaceId_nameKey_key" ON "Assignee"("spaceId", "nameKey");

DROP INDEX "SupportType_nameKey_key";
CREATE UNIQUE INDEX "SupportType_spaceId_nameKey_key" ON "SupportType"("spaceId", "nameKey");

-- NULLS NOT DISTINCT, as in 20261114120000_unique_catalog_names, which says why: without it two
-- main modules (no parent) of one space could repeat a name. Prisma cannot say it in schema.prisma.
DROP INDEX "SystemModule_parentId_nameKey_key";
CREATE UNIQUE INDEX "SystemModule_spaceId_parentId_nameKey_key" ON "SystemModule"("spaceId", "parentId", "nameKey") NULLS NOT DISTINCT;

-- 5. A row only points at a row of its own space. Each key a row of a space points at becomes the
-- pair (id, space): the foreign key checks both, so a reference to a row of another space fails as
-- one to a row that does not exist (docs/multi-tenant.md 3.7). First the pairs, unique, that the
-- keys point at.
CREATE UNIQUE INDEX "Ticket_id_spaceId_key" ON "Ticket"("id", "spaceId");
CREATE UNIQUE INDEX "Company_id_spaceId_key" ON "Company"("id", "spaceId");
CREATE UNIQUE INDEX "Assignee_id_spaceId_key" ON "Assignee"("id", "spaceId");
CREATE UNIQUE INDEX "SupportType_id_spaceId_key" ON "SupportType"("id", "spaceId");
CREATE UNIQUE INDEX "SystemModule_id_spaceId_key" ON "SystemModule"("id", "spaceId");

-- The case of a note, an attachment, a history entry, a responsible or a support type: deleting the
-- case deletes them, as before.
ALTER TABLE "TicketNote" DROP CONSTRAINT "TicketNote_ticketId_fkey";
ALTER TABLE "TicketNote" ADD CONSTRAINT "TicketNote_ticketId_spaceId_fkey"
    FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Attachment" DROP CONSTRAINT "Attachment_ticketId_fkey";
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_ticketId_spaceId_fkey"
    FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketHistory" DROP CONSTRAINT "TicketHistory_ticketId_fkey";
ALTER TABLE "TicketHistory" ADD CONSTRAINT "TicketHistory_ticketId_spaceId_fkey"
    FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketAssignee" DROP CONSTRAINT "TicketAssignee_ticketId_fkey";
ALTER TABLE "TicketAssignee" ADD CONSTRAINT "TicketAssignee_ticketId_spaceId_fkey"
    FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketSupportType" DROP CONSTRAINT "TicketSupportType_ticketId_fkey";
ALTER TABLE "TicketSupportType" ADD CONSTRAINT "TicketSupportType_ticketId_spaceId_fkey"
    FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;

-- The catalog entries a case names. Restrict, as before for the company, a responsible and a
-- support type: the API does not delete one with cases.
ALTER TABLE "Ticket" DROP CONSTRAINT "Ticket_companyId_fkey";
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_companyId_spaceId_fkey"
    FOREIGN KEY ("companyId", "spaceId") REFERENCES "Company"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TicketAssignee" DROP CONSTRAINT "TicketAssignee_assigneeId_fkey";
ALTER TABLE "TicketAssignee" ADD CONSTRAINT "TicketAssignee_assigneeId_spaceId_fkey"
    FOREIGN KEY ("assigneeId", "spaceId") REFERENCES "Assignee"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TicketSupportType" DROP CONSTRAINT "TicketSupportType_supportTypeId_fkey";
ALTER TABLE "TicketSupportType" ADD CONSTRAINT "TicketSupportType_supportTypeId_spaceId_fkey"
    FOREIGN KEY ("supportTypeId", "spaceId") REFERENCES "SupportType"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The module of a case and the parent of a module were SET NULL. With a key of two columns, SET NULL
-- would empty "spaceId" too, and the row would fail on its NOT NULL: a 500 instead of a refusal. The
-- API never deletes a module (it deactivates it), so a module in use, or with submodules, cannot be
-- deleted: Restrict, as the other catalogs (docs/multi-tenant-spikes.md, S2).
ALTER TABLE "Ticket" DROP CONSTRAINT "Ticket_moduleId_fkey";
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_moduleId_spaceId_fkey"
    FOREIGN KEY ("moduleId", "spaceId") REFERENCES "SystemModule"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SystemModule" DROP CONSTRAINT "SystemModule_parentId_fkey";
ALTER TABLE "SystemModule" ADD CONSTRAINT "SystemModule_parentId_spaceId_fkey"
    FOREIGN KEY ("parentId", "spaceId") REFERENCES "SystemModule"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 6. A row never changes space. A write that sets "spaceId" (Prisma's `connect` writes the column
-- the keys share) would move the row to another space, and with ON UPDATE CASCADE every row that
-- hangs from it (docs/multi-tenant.md 3.7). Writing the same space again is not a change.
CREATE FUNCTION "space_id_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Una fila de "%" no puede cambiar de espacio (spaceId % a %).', TG_TABLE_NAME, OLD."spaceId", NEW."spaceId"
        USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER "Assignee_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Assignee"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "TicketAssignee_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "TicketAssignee"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "Company_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Company"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "SupportType_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "SupportType"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "TicketSupportType_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "TicketSupportType"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "SystemModule_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "SystemModule"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "SlaPolicy_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "SlaPolicy"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "Ticket_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Ticket"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "TicketNote_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "TicketNote"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "Attachment_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Attachment"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "TicketHistory_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "TicketHistory"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "Setting_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Setting"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "UserPreference_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "UserPreference"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "AiProviderConfig_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "AiProviderConfig"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
