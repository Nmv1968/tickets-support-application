-- Roles and memberships (docs/multi-tenant.md, phase 1D and 6.1, step 3). What a user may do stops
-- being a column of the user and becomes their membership in a space, which names a role of that
-- space. Nothing a person sees changes: each user of v1 gets a membership of space 1 with the role
-- they had, active or not as they were.
--
-- No session ends: "tokenVersion" stays as it is, so whoever is logged in goes on.
--
-- What schema.prisma cannot say, and so `prisma migrate diff` does not compare, lives only here: the
-- trigger that keeps a row in its space (checked by api/src/database/spaces.db-spec.ts) and the one
-- that keeps the system roles as they are (api/src/database/memberships.db-spec.ts).

-- 1. What a role may say: the 11 permissions, and which of the two system roles it is. The old type
-- of the column "User"."role" gives up its name and goes at the end, once the memberships are made
-- from it.
CREATE TYPE "Permission" AS ENUM (
    'casos.ver',
    'casos.editar',
    'casos.cerrar',
    'casos.archivar',
    'catalogos.editar',
    'usuarios.gestionar',
    'config.sla',
    'config.ia',
    'importar',
    'exportar',
    'dashboard.ver'
);
CREATE TYPE "SystemRole" AS ENUM ('ADMIN', 'AGENT');
ALTER TYPE "Role" RENAME TO "LegacyRole";

-- 2. The roles of each space. As every table of a space: "spaceId" defaults to the space of the
-- transaction (20261214120000_space_guc_defaults), and a row points only at rows of its own space,
-- through the pair (id, spaceId) (20261209120000_spaces).
CREATE TABLE "SpaceRole" (
    "id" SERIAL NOT NULL,
    "spaceId" INTEGER NOT NULL DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "systemKey" "SystemRole",
    "permissions" "Permission"[] NOT NULL DEFAULT ARRAY[]::"Permission"[],

    CONSTRAINT "SpaceRole_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SpaceRole_spaceId_nameKey_key" ON "SpaceRole"("spaceId", "nameKey");
CREATE UNIQUE INDEX "SpaceRole_spaceId_systemKey_key" ON "SpaceRole"("spaceId", "systemKey");
CREATE UNIQUE INDEX "SpaceRole_id_spaceId_key" ON "SpaceRole"("id", "spaceId");

ALTER TABLE "SpaceRole" ADD CONSTRAINT "SpaceRole_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. The memberships: one per user and space. "removedAt" takes a user out of a space without
-- deleting the row, so their name still shows as the author of what they did.
CREATE TABLE "Membership" (
    "userId" INTEGER NOT NULL,
    "spaceId" INTEGER NOT NULL DEFAULT NULLIF(current_setting('app.space_id', true), '')::integer,
    "roleId" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("userId", "spaceId")
);

ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The pair: a membership never names a role of another space. A role somebody has is not deleted.
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_roleId_spaceId_fkey"
    FOREIGN KEY ("roleId", "spaceId") REFERENCES "SpaceRole"("id", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. The two system roles of every space that exists. Their permissions stay empty: they come from
-- the code of the API (SYSTEM_PERMISSIONS, api/src/common/permissions.ts), because no one may change
-- these rows (step 7). Their ids come from the sequence, so the next role takes the next one. A space
-- made later gets its own from the API (api/src/spaces/space-provisioner.ts), with these names.
INSERT INTO "SpaceRole" ("spaceId", "name", "nameKey", "systemKey")
SELECT s."id", r."name", r."nameKey", r."systemKey"::"SystemRole"
FROM "Space" s
CROSS JOIN (VALUES (1, 'Administrador', 'administrador', 'ADMIN'), (2, 'Agente', 'agente', 'AGENT')) AS r("order", "name", "nameKey", "systemKey")
ORDER BY s."id", r."order";

-- 5. Each user of v1 goes to space 1, where all the data of v1 is, with the role they had: ADMIN is
-- Administrador and AGENT is Agente. An inactive user stays out, the assistant user of the MCP server
-- is an agent as it was, and each one has been in since they were created. Both sides go as text:
-- there is no operator between the two types.
INSERT INTO "Membership" ("userId", "spaceId", "roleId", "active", "createdAt")
SELECT u."id", r."spaceId", r."id", u."active", u."createdAt"
FROM "User" u
JOIN "SpaceRole" r ON r."spaceId" = 1 AND r."systemKey"::text = u."role"::text
ORDER BY u."id";

-- 6. What stays on the user is global. Nobody is a superadmin nor the assistant yet: the migration
-- cannot read the .env that says who they are, and the API marks them as it starts (SeedService).
ALTER TABLE "User" ADD COLUMN "isSuperadmin" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "isAssistant" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" DROP COLUMN "role";
DROP TYPE "LegacyRole";

-- 7. What no write may do. A role and a membership never change space (20261209120000_spaces).
CREATE TRIGGER "SpaceRole_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "SpaceRole"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();
CREATE TRIGGER "Membership_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Membership"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();

-- A system role stays as it was made, whatever role of the database writes: no UPDATE of one, nor one
-- that makes a system role of another, and no DELETE but with its space, once the space is marked as
-- deleted (its purge, phase 3). Phase 6 replaces this function to let an import undo its space too.
CREATE FUNCTION "system_role_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'Un rol de sistema no se puede cambiar (rol % "%", del espacio %).', OLD."id", OLD."name", OLD."spaceId"
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "Space" s WHERE s."id" = OLD."spaceId" AND s."deletedAt" IS NOT NULL) THEN
        RAISE EXCEPTION 'Un rol de sistema solo se borra con su espacio (rol % "%", del espacio %).', OLD."id", OLD."name", OLD."spaceId"
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
END
$$;

CREATE TRIGGER "SpaceRole_system_update" BEFORE UPDATE ON "SpaceRole"
    FOR EACH ROW WHEN (OLD."systemKey" IS NOT NULL OR NEW."systemKey" IS NOT NULL) EXECUTE FUNCTION "system_role_immutable"();
CREATE TRIGGER "SpaceRole_system_delete" BEFORE DELETE ON "SpaceRole"
    FOR EACH ROW WHEN (OLD."systemKey" IS NOT NULL) EXECUTE FUNCTION "system_role_immutable"();
