-- The notices of the bell for one person: a case that somebody else made them a responsible of, through
-- the responsible they are (20261217100000_assignee_user). Written by the API in the transaction that
-- assigns the case (api/src/notices/), marked read by the person, and deleted with the case: not written
-- once and kept, as "Alert" is.
--
-- A table of a space as every other one (docs/multi-tenant.md 2 and 3.7): "spaceId" with the space of the
-- transaction as its default, a row that never changes space, the case through the pair (ticketId,
-- spaceId), and the four policies of 20261215160000_row_level_security. What schema.prisma cannot say,
-- and so `prisma migrate diff` does not compare, lives only here: the trigger and the policies, checked by
-- api/src/database/spaces.db-spec.ts, rls.db-spec.ts and notices.db-spec.ts. The person and who assigned
-- the case are users, of no space: a simple key to "User", as the author of a case.
CREATE TABLE "Notice" (
    "id" SERIAL NOT NULL,
    "spaceId" INTEGER NOT NULL DEFAULT (NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer,
    "userId" INTEGER NOT NULL,
    "ticketId" INTEGER NOT NULL,
    "actorId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),

    CONSTRAINT "Notice_pkey" PRIMARY KEY ("id")
);

-- The notices of one person in their space, the newest first; and the ones of a case, which go with it.
CREATE INDEX "Notice_spaceId_userId_id_idx" ON "Notice"("spaceId", "userId", "id");
CREATE INDEX "Notice_ticketId_idx" ON "Notice"("ticketId");

ALTER TABLE "Notice" ADD CONSTRAINT "Notice_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Notice" ADD CONSTRAINT "Notice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notice" ADD CONSTRAINT "Notice_ticketId_spaceId_fkey" FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notice" ADD CONSTRAINT "Notice_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A row never changes space (20261209120000_spaces).
CREATE TRIGGER "Notice_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON "Notice"
    FOR EACH ROW WHEN (OLD."spaceId" IS DISTINCT FROM NEW."spaceId") EXECUTE FUNCTION "space_id_immutable"();

-- Its rows and no other, as every table of a space: only a read may go to every space (app.all_spaces).
ALTER TABLE "Notice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notice" FORCE ROW LEVEL SECURITY;

CREATE POLICY "Notice_select" ON "Notice" FOR SELECT USING ("spaceId" = "app_space_id"() OR "app_all_spaces"());
CREATE POLICY "Notice_insert" ON "Notice" FOR INSERT WITH CHECK ("spaceId" = "app_space_id"());
CREATE POLICY "Notice_update" ON "Notice" FOR UPDATE USING ("spaceId" = "app_space_id"()) WITH CHECK ("spaceId" = "app_space_id"());
CREATE POLICY "Notice_delete" ON "Notice" FOR DELETE USING ("spaceId" = "app_space_id"());

-- Empty, and read under a policy from the first request: its statistics, as the ones of the other tables
-- with a policy (20261215160000_row_level_security).
ANALYZE "Notice";
