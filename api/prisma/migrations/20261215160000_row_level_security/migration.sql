-- Row-level security (docs/multi-tenant.md, phase 1F, section 3.5): the database keeps the data of each
-- space to itself, whatever query the API sends. The context is four settings of the transaction, which
-- the API writes with set_config(…, true) before its queries (api/src/spaces/prisma-extension.ts). With
-- none of them set, no row of a space is seen and none is written.
--
-- ENABLE and FORCE: the policies hold the owner of the tables too. They never hold a superuser, such as
-- the `support` of docker-compose.yml, nor a role with BYPASSRLS. A migration that changes the data of
-- one of these tables has to lift FORCE while it does, for the owners that are neither (CONTRIBUTING.md,
-- "API").
--
-- What schema.prisma cannot say, and so `prisma migrate diff` does not compare, lives only here: every
-- function, policy and trigger of this file is checked by api/src/database/rls.db-spec.ts. Who may run
-- the functions is not here, as no migration names a role: api/src/db-roles.ts gives the ones named
-- app_* to the role of the API.

-- 1. The context. A body of the SQL standard is parsed now, so no search_path changes what it means;
-- and as each is one STABLE expression, the planner puts it in place and can use the indexes on it.
CREATE FUNCTION "app_space_id"() RETURNS integer LANGUAGE sql STABLE PARALLEL SAFE
    RETURN NULLIF(current_setting('app.space_id', true), '')::integer;

CREATE FUNCTION "app_user_id"() RETURNS integer LANGUAGE sql STABLE PARALLEL SAFE
    RETURN NULLIF(current_setting('app.user_id', true), '')::integer;

CREATE FUNCTION "app_all_spaces"() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
    RETURN COALESCE(current_setting('app.all_spaces', true), '') = 'on';

CREATE FUNCTION "app_console"() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
    RETURN COALESCE(current_setting('app.console', true), '') = 'on';

-- 2. In how many spaces other than `space` the user `uid` has a membership, in any state: the policies
-- of "Membership" hide those rows from a space, and the answer is only the number. It runs as the owner
-- of the tables, whom FORCE holds too unless it is a superuser: so it reads every space while it counts,
-- and leaves the context as it was.
CREATE FUNCTION "app_user_other_spaces"(uid integer, space integer) RETURNS integer
    LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
DECLARE
    before text := COALESCE(current_setting('app.all_spaces', true), '');
    others integer;
BEGIN
    PERFORM set_config('app.all_spaces', 'on', true);
    SELECT count(*) INTO others FROM "Membership" m WHERE m."userId" = uid AND m."spaceId" IS DISTINCT FROM space;
    PERFORM set_config('app.all_spaces', before, true);
    RETURN others;
END
$$;

-- SECURITY DEFINER: its search_path is fixed, with the temporary tables last, or who calls it could put a
-- "Membership" of their own before the real one. The schema is the one of the installation (?schema= of
-- its URL), not always public.
DO $$
BEGIN
    EXECUTE format('ALTER FUNCTION "app_user_other_spaces"(integer, integer) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$$;

-- PostgreSQL lets every role run a new function. Each start of the API takes it back too (db-roles.ts):
-- a backup made with --no-privileges does not keep this line.
REVOKE ALL ON FUNCTION "app_user_other_spaces"(integer, integer) FROM PUBLIC;

-- 3. The tables of a space: its rows and no other. Only a read may go to every space (app.all_spaces).
DO $$
DECLARE
    tab text;
BEGIN
    FOREACH tab IN ARRAY ARRAY['Assignee', 'TicketAssignee', 'Company', 'SupportType', 'TicketSupportType', 'SystemModule', 'SlaPolicy',
                               'Ticket', 'TicketNote', 'Attachment', 'TicketHistory', 'Setting', 'UserPreference', 'AiProviderConfig',
                               'SpaceRole', 'Membership']
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tab);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tab);
        -- The two tables of who works in a space are read in one more case, below.
        IF tab NOT IN ('SpaceRole', 'Membership') THEN
            EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING ("spaceId" = "app_space_id"() OR "app_all_spaces"())', tab || '_select', tab);
        END IF;
        EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK ("spaceId" = "app_space_id"())', tab || '_insert', tab);
        EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING ("spaceId" = "app_space_id"()) WITH CHECK ("spaceId" = "app_space_id"())', tab || '_update', tab);
        EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING ("spaceId" = "app_space_id"())', tab || '_delete', tab);
    END LOOP;
END
$$;

-- Before there is a space, a session reads where its user may work: their memberships, and the role of
-- each. Only to read: nobody writes in a space other than the one of the context.
CREATE POLICY "Membership_select" ON "Membership" FOR SELECT
    USING ("spaceId" = "app_space_id"() OR "app_all_spaces"() OR "userId" = "app_user_id"());

CREATE POLICY "SpaceRole_select" ON "SpaceRole" FOR SELECT
    USING (
        "spaceId" = "app_space_id"()
        OR "app_all_spaces"()
        OR EXISTS (
            SELECT 1 FROM "Membership" m
            WHERE m."roleId" = "SpaceRole"."id" AND m."spaceId" = "SpaceRole"."spaceId" AND m."userId" = "app_user_id"()
        )
    );

-- 4. The users belong to no space. One sees oneself, whoever has or had a membership in the space (the
-- author of a case stays after leaving), and the superadmins, who sign in any space.
ALTER TABLE "User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "User" FORCE ROW LEVEL SECURITY;

CREATE POLICY "User_select" ON "User" FOR SELECT
    USING (
        "id" = "app_user_id"()
        OR "app_all_spaces"()
        OR "app_console"()
        OR "isSuperadmin"
        OR EXISTS (SELECT 1 FROM "Membership" m WHERE m."userId" = "User"."id" AND m."spaceId" = "app_space_id"())
    );

-- A new user is in no space yet, so its INSERT cannot answer the row (RETURNING): the API takes the id
-- from the sequence first (api/src/users/accounts.ts). The flags of the row are checked in 5.
CREATE POLICY "User_insert" ON "User" FOR INSERT WITH CHECK (true);

-- Whether the user of the context is an active superadmin. The table says it, not the API. Not a part
-- of the policy below: a policy of "User" that reads "User" would call itself.
CREATE FUNCTION "app_user_is_superadmin"() RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE
    RETURN EXISTS (SELECT 1 FROM "User" u WHERE u."id" = "app_user_id"() AND u."isSuperadmin" AND u."active");

-- The account of a user is one for every space: from a space, its administrators change the ones of
-- their members who are in no other space and are no superadmin; a superadmin, the one of any member.
CREATE POLICY "User_update" ON "User" FOR UPDATE
    USING (
        "id" = "app_user_id"()
        OR "app_console"()
        OR (
            EXISTS (SELECT 1 FROM "Membership" m WHERE m."userId" = "User"."id" AND m."spaceId" = "app_space_id"())
            AND (
                "app_user_is_superadmin"()
                OR (NOT "isSuperadmin" AND "app_user_other_spaces"("id", "app_space_id"()) = 0)
            )
        )
    );

CREATE POLICY "User_delete" ON "User" FOR DELETE USING ("app_console"());

-- 5. Who is a superadmin, and which user is the assistant, changes only from the console (app.console),
-- also on the row of oneself, which the policy above lets one change. It goes for the role of the API:
-- the owner of the table, whoever is a member of it and a superuser are who runs the server, and change
-- them by hand (README.md, "Usuarios y roles").
CREATE FUNCTION "user_flags_console"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF pg_catalog.pg_has_role(current_user, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'MEMBER') THEN
        RETURN NEW;
    END IF;
    IF "app_console"() THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Las marcas de superadministrador y de asistente de un usuario solo cambian desde la consola (usuario %).', NEW."id"
        USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER "User_flags_insert" BEFORE INSERT ON "User"
    FOR EACH ROW WHEN (NEW."isSuperadmin" OR NEW."isAssistant") EXECUTE FUNCTION "user_flags_console"();
CREATE TRIGGER "User_flags_update" BEFORE UPDATE ON "User"
    FOR EACH ROW WHEN (OLD."isSuperadmin" IS DISTINCT FROM NEW."isSuperadmin" OR OLD."isAssistant" IS DISTINCT FROM NEW."isAssistant")
    EXECUTE FUNCTION "user_flags_console"();

-- 6. The audit: the rows of the space, read and added to. No policy to change or delete one: not even
-- the triggers of 20261215140000_audit_log are reached.
ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;

CREATE POLICY "AuditLog_select" ON "AuditLog" FOR SELECT USING ("spaceId" = "app_space_id"() OR "app_all_spaces"());
CREATE POLICY "AuditLog_insert" ON "AuditLog" FOR INSERT WITH CHECK ("spaceId" = "app_space_id"());

-- The rows of no space are written by audit_insert_global, which runs as the owner of the table: FORCE
-- would refuse them to one that is not a superuser. It has to see them too: its ON CONFLICT looks at
-- "dedupeKey", and PostgreSQL checks then that the new row can be read.
CREATE POLICY "AuditLog_global_select" ON "AuditLog" FOR SELECT
    USING (
        "spaceId" IS NULL
        AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = '"AuditLog"'::regclass), 'USAGE')
    );
CREATE POLICY "AuditLog_global_insert" ON "AuditLog" FOR INSERT
    WITH CHECK (
        "spaceId" IS NULL
        AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = '"AuditLog"'::regclass), 'USAGE')
    );

-- 7. The statistics of the tables. "spaceId" is new in an installation that updates, and autovacuum
-- takes a minute to look at it: until then the planner expects one row where a policy leaves them
-- all, and the list of 20,000 cases, which takes milliseconds, took more than 30 s.
ANALYZE "Assignee", "TicketAssignee", "Company", "SupportType", "TicketSupportType", "SystemModule", "SlaPolicy",
        "Ticket", "TicketNote", "Attachment", "TicketHistory", "Setting", "UserPreference", "AiProviderConfig",
        "SpaceRole", "Membership", "User", "AuditLog";
