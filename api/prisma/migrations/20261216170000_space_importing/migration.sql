-- A space that is being filled from a package or from a backup of v1 (docs/multi-tenant.md, phase 6).
-- Nobody is in it until its import ends and makes it ACTIVE.

-- The new value cannot be used in the transaction that adds it: nothing below does. The function names
-- it in its body, which PostgreSQL only reads when the function runs.
ALTER TYPE "SpaceStatus" ADD VALUE 'IMPORTING';

-- As 20261215120000_roles_memberships left it, but for one more case: the system roles of a space that is
-- still being imported go too. An import that fails undoes its space, and nobody ever worked in it.
CREATE OR REPLACE FUNCTION "system_role_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'Un rol de sistema no se puede cambiar (rol % "%", del espacio %).', OLD."id", OLD."name", OLD."spaceId"
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "Space" s WHERE s."id" = OLD."spaceId" AND (s."deletedAt" IS NOT NULL OR s."status" = 'IMPORTING')) THEN
        RAISE EXCEPTION 'Un rol de sistema solo se borra con su espacio (rol % "%", del espacio %).', OLD."id", OLD."name", OLD."spaceId"
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
END
$$;
