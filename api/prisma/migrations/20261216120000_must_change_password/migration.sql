-- A password somebody else set (docs/multi-tenant.md, phase 3). The console of the superadmin turns the
-- column on with the password it gives a user, and changing their own turns it off: until then their
-- session may only do that. Nobody has it on after the update: no password was given that way before.
ALTER TABLE "User" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
