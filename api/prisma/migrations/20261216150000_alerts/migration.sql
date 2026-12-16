-- The viewer of the audit and the alerts (docs/multi-tenant.md, phase 5 and 10.9).
--
-- What schema.prisma cannot say, and so `prisma migrate diff` does not compare, lives only here: the
-- triggers, the policies and the functions (checked by api/src/database/alerts.db-spec.ts). What the
-- role of the API may do with the table and the functions is in api/src/db-roles.ts.

-- 1. A page of the audit of a space: its rows before an id, the newest first.
CREATE INDEX "AuditLog_spaceId_id_idx" ON "AuditLog"("spaceId", "id");

-- 2. Up to which alert of the console each superadmin has read.
ALTER TABLE "User" ADD COLUMN "alertsReadId" INTEGER;

-- 3. The alerts. A row is written once and stays until its space is deleted.
CREATE TABLE "Alert" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "spaceId" INTEGER,
    "kind" TEXT NOT NULL,
    "actorUserId" INTEGER,
    "actorUsername" TEXT,
    "details" JSONB NOT NULL,
    "dedupeKey" TEXT,

    CONSTRAINT "Alert_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Alert_dedupeKey_key" ON "Alert"("dedupeKey");
CREATE INDEX "Alert_spaceId_id_idx" ON "Alert"("spaceId", "id");
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- As the audit, but for one case: the alerts of a space that is deleted go with it. ENABLE ALWAYS: also
-- with session_replication_role = replica, which turns off the triggers that are only enabled.
CREATE FUNCTION "alert_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM "Space" s WHERE s."id" = OLD."spaceId" AND s."deletedAt" IS NOT NULL) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Una alerta no se puede cambiar ni borrar (% en "Alert").', TG_OP
        USING ERRCODE = 'check_violation';
END
$$;

-- Separate, as TRUNCATE has no row: the function above would read OLD.
CREATE FUNCTION "alert_no_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Una alerta no se puede cambiar ni borrar (% en "Alert").', TG_OP
        USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER "Alert_immutable" BEFORE UPDATE OR DELETE ON "Alert"
    FOR EACH ROW EXECUTE FUNCTION "alert_immutable"();
CREATE TRIGGER "Alert_no_truncate" BEFORE TRUNCATE ON "Alert"
    FOR EACH STATEMENT EXECUTE FUNCTION "alert_no_truncate"();
ALTER TABLE "Alert" ENABLE ALWAYS TRIGGER "Alert_immutable";
ALTER TABLE "Alert" ENABLE ALWAYS TRIGGER "Alert_no_truncate";

-- 4. Row-level security, as the audit has it: a space reads and adds its own, and only a read may go to
-- every space. No policy to change one.
ALTER TABLE "Alert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Alert" FORCE ROW LEVEL SECURITY;

CREATE POLICY "Alert_select" ON "Alert" FOR SELECT USING ("spaceId" = "app_space_id"() OR "app_all_spaces"());
CREATE POLICY "Alert_insert" ON "Alert" FOR INSERT WITH CHECK ("spaceId" = "app_space_id"());

-- For the two functions below, which run as the owner of the table: FORCE holds it too when it is not a
-- superuser. The role of the API has none of these.
CREATE POLICY "Alert_global_select" ON "Alert" FOR SELECT
    USING (
        "spaceId" IS NULL
        AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = '"Alert"'::regclass), 'USAGE')
    );
CREATE POLICY "Alert_global_insert" ON "Alert" FOR INSERT
    WITH CHECK (
        "spaceId" IS NULL
        AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = '"Alert"'::regclass), 'USAGE')
    );
CREATE POLICY "Alert_purge" ON "Alert" FOR DELETE
    USING (
        "spaceId" = "app_space_id"()
        AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = '"Alert"'::regclass), 'USAGE')
    );

-- The only way in of an alert of the whole installation. Answers its id, or null when there is already one
-- with that dedupeKey.
CREATE FUNCTION "app_alert_insert"(
    kind text,
    actor_user_id integer,
    actor_username text,
    details jsonb,
    dedupe_key text
) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$
    INSERT INTO "Alert" ("createdAt", "kind", "actorUserId", "actorUsername", "details", "dedupeKey")
    VALUES (now() AT TIME ZONE 'UTC', $1, $2, $3, $4, $5)
    ON CONFLICT ("dedupeKey") DO NOTHING
    RETURNING "id"
$$;

-- The alerts of the space of the context go with it. For the purge of a deleted space (SpacePurge): while
-- the space is in use, Alert_immutable refuses it. Answers how many there were.
CREATE FUNCTION "app_alert_purge"() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    purged integer;
BEGIN
    DELETE FROM "Alert" WHERE "spaceId" = "app_space_id"();
    GET DIAGNOSTICS purged = ROW_COUNT;
    RETURN purged;
END
$$;

-- They run as the owner of the table: their search_path is fixed, with the temporary tables last, or who
-- calls them could put an "Alert" of their own before the real one. The schema is the one of the
-- installation (?schema= of its URL), not always public.
DO $$
BEGIN
    EXECUTE format('ALTER FUNCTION "app_alert_insert"(text, integer, text, jsonb, text) SET search_path = pg_catalog, %I, pg_temp', current_schema());
    EXECUTE format('ALTER FUNCTION "app_alert_purge"() SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$$;

-- PostgreSQL lets every role run a new function. Each start of the API takes it back too (db-roles.ts):
-- a backup made with --no-privileges does not keep these lines.
REVOKE ALL ON FUNCTION "app_alert_insert"(text, integer, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_alert_purge"() FROM PUBLIC;

-- Empty, and read under a policy from the first request: its statistics, as the ones of the other tables
-- with a policy (20261215160000_row_level_security).
ANALYZE "Alert";
