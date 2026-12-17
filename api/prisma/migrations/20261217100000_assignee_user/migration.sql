-- A responsible may be the user who attends its cases: "Mis casos" in the list, and the notice of the
-- bell when somebody else gives them a case. The link is a column of the responsible, null for none,
-- as every responsible was before: no row changes.
--
-- It points at the membership of the user in the same space, the pair (userId, spaceId), so a user who
-- never was in the space cannot be linked, as a row of a space points only at rows of its own
-- (docs/multi-tenant.md 3.7, 20261209120000_spaces). Restrict, as the module of a case: SET NULL would
-- empty "spaceId" too. A membership is only deleted with its space, whose purge deletes the responsibles
-- before (api/src/admin/space-purge.service.ts). api/src/database/spaces.db-spec.ts checks the key.
ALTER TABLE "Assignee" ADD COLUMN "userId" INTEGER;

-- A user is one responsible at most in each space. The rows without one are not compared: NULLs are
-- distinct.
CREATE UNIQUE INDEX "Assignee_spaceId_userId_key" ON "Assignee"("spaceId", "userId");

ALTER TABLE "Assignee" ADD CONSTRAINT "Assignee_userId_spaceId_fkey"
    FOREIGN KEY ("userId", "spaceId") REFERENCES "Membership"("userId", "spaceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The responsible of a user is looked for by this column: the planner learns of it now, and not when
-- autovacuum gets to it (CONTRIBUTING.md, "API").
ANALYZE "Assignee";
