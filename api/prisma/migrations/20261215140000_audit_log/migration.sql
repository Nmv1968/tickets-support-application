-- The audit (docs/multi-tenant.md, phase 1E, sections 2 and 5): who did what, when and from where. A
-- row is written once and stays: no UPDATE, DELETE nor TRUNCATE, not even of the owner of the table.
--
-- No foreign keys: SET NULL and CASCADE are an UPDATE and a DELETE, and RESTRICT would keep a user or
-- a space from going away. Each row carries its own copy of the slug of the space and of the username.
--
-- What schema.prisma cannot say, and so `prisma migrate diff` does not compare, lives only here: the
-- triggers and the function (checked by api/src/database/audit.db-spec.ts). What the role of the API
-- may do with the table is not here either, as no migration names a role: api/src/db-roles.ts.

CREATE TABLE "AuditLog" (
    "id" BIGSERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "spaceId" INTEGER,
    "spaceSlug" TEXT,
    "actorUserId" INTEGER,
    "actorUsername" TEXT NOT NULL,
    "asSuperadmin" BOOLEAN NOT NULL DEFAULT false,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "details" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,
    "dedupeKey" TEXT,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuditLog_dedupeKey_key" ON "AuditLog"("dedupeKey");
CREATE INDEX "AuditLog_spaceId_createdAt_idx" ON "AuditLog"("spaceId", "createdAt");
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- 1. A row never changes nor goes away. ENABLE ALWAYS: also with session_replication_role = replica,
-- which turns off the triggers that are only enabled.
CREATE FUNCTION "audit_log_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'La auditoría no se puede cambiar ni borrar (% en "AuditLog").', TG_OP
        USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER "AuditLog_immutable" BEFORE UPDATE OR DELETE ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION "audit_log_immutable"();
CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON "AuditLog"
    FOR EACH STATEMENT EXECUTE FUNCTION "audit_log_immutable"();
ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_immutable";
ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_no_truncate";

-- 2. A row of no space (what happens to the whole installation: a login, the start-up) enters only
-- through audit_insert_global, below, which runs as the owner of the table. The role of the API, which
-- may insert the rows of a space, is refused as by a missing privilege.
CREATE FUNCTION "audit_log_global_row"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF pg_catalog.pg_has_role(current_user, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Una fila de auditoría sin espacio solo entra por audit_insert_global.'
        USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER "AuditLog_global_row" BEFORE INSERT ON "AuditLog"
    FOR EACH ROW WHEN (NEW."spaceId" IS NULL) EXECUTE FUNCTION "audit_log_global_row"();
ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_global_row";

-- A row with a dedupeKey that is already there is written only once.
CREATE FUNCTION "audit_insert_global"(
    space_slug text,
    actor_user_id integer,
    actor_username text,
    as_superadmin boolean,
    action text,
    target_type text,
    target_id text,
    details jsonb,
    ip text,
    user_agent text,
    dedupe_key text
) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
    INSERT INTO "AuditLog" ("createdAt", "spaceSlug", "actorUserId", "actorUsername", "asSuperadmin", "action",
                            "targetType", "targetId", "details", "ip", "userAgent", "dedupeKey")
    VALUES (now() AT TIME ZONE 'UTC', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT ("dedupeKey") DO NOTHING
$$;

-- It runs as the owner of the table: its search_path is fixed, with the temporary tables last, or who
-- calls it could put an "AuditLog" of their own before the real one. The schema is the one of the
-- installation (?schema= of its URL), not always public.
DO $$
BEGIN
    EXECUTE format('ALTER FUNCTION "audit_insert_global"(text, integer, text, boolean, text, text, text, jsonb, text, text, text) '
                   'SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$$;

-- PostgreSQL lets every role run a new function. Each start of the API takes it back too (db-roles.ts):
-- a backup made with --no-privileges does not keep this line.
REVOKE ALL ON FUNCTION "audit_insert_global"(text, integer, text, boolean, text, text, text, jsonb, text, text, text) FROM PUBLIC;
