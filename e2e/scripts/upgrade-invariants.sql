-- What an update must keep of the data of an installation of the v1 (tag v1.0.0), as one JSON
-- document. Read twice on the same stack, and the two answers are compared:
--   before: by `node scripts/stack.mjs upgrade`, on the restored backup, before the API of the
--           checkout starts on it; saved in e2e/.upgrade-<project>.json (the snapshot);
--   after:  by the suite "upgrade" (tests/upgrade), once that API applied its migrations, through
--           `node scripts/stack.mjs psql -qAt -f scripts/upgrade-invariants.sql`.
-- By hand, the same command prints it. `npm run test:db` in api/ reads it too, through Prisma
-- (src/database/migrations.db-spec.ts): on the v1 backup before and after `prisma migrate deploy`,
-- with no API start-up in between, so all of it but `migrations` must come out the same.
--
-- Version v1: the tables and columns of the v1. A phase that changes one of them changes this file
-- in the same pull request, so that it reads the v1 value from both schemas (the case code from its
-- new number, the role from the membership...), and says here what it changed. Only reads.
-- Changed since, by phase (docs/multi-tenant.md):
--   1B: the code of a case comes from its number (Ticket.number), through `code` below. Every table
--       of a space got "spaceId", and Ticket "number": no column this file names changed, so the
--       lists of columns of contentMd5, notesMd5 and historyMd5 stay as they were.
--   1D: the role of a user, and whether they are active, come from their membership of space 1,
--       where the update puts every user of the v1, through `membership` below. The v1 has them in
--       "User": there `users` reads both from it. Who is a superadmin or the assistant (two new
--       columns of "User") is not here: the v1 has nothing to compare it with, and the start-up
--       marks them, not the migration.
--
-- What it does not compare, on purpose:
--   - the number of rows of _prisma_migrations: an update adds its own. `migrations` lists the
--     applied ones, and the suite checks that those of before are still there;
--   - the password hashes and tokenVersion of the users: the start-up rewrites them when the .env
--     says so (api/src/seed.service.ts); the suite checks the users against what it does;
--   - the AI keys themselves: they are encrypted with a random IV. `hasKey` says whether there is
--     one, and the snapshot keeps what Configuración > IA shows of it, to compare with the API.
WITH code AS (
  -- The code of each case, as the app shows it (api/src/common/labels.ts, ticketCode): SOP- and its
  -- number, in 5 digits or more. Since 1B the number is a column of its own, equal to the id after
  -- the update (docs/multi-tenant.md 3.9); the v1 has none, and its code is the id. The column is
  -- read through to_jsonb(t), which only has the key "number" where the column exists, so the same
  -- query answers on both schemas.
  SELECT t.id, 'SOP-' || lpad(k.num::text, greatest(5, length(k.num::text)), '0') AS code
  FROM "Ticket" t
  CROSS JOIN LATERAL (SELECT coalesce((to_jsonb(t) ->> 'number')::int, t.id) AS num) k
),
membership AS (
  -- The membership of space 1 of each user, with the system role it names (ADMIN, AGENT: the two
  -- roles of the v1). Since 1D; the v1 has neither table, and a query that names a table that does
  -- not exist fails even where it would not read it. So its text goes to query_to_xml, which runs it
  -- only where to_regclass finds the table, and answers one XML with one JSON in it.
  SELECT (row_of ->> 'userId')::int AS "userId", row_of ->> 'role' AS role, (row_of ->> 'active')::boolean AS active
  FROM (
    SELECT CASE WHEN to_regclass('"Membership"') IS NOT NULL THEN
      (xpath('/row/rows/text()', query_to_xml($q$
        SELECT json_agg(json_build_object('userId', m."userId", 'role', r."systemKey", 'active', m.active AND m."removedAt" IS NULL)) AS rows
        FROM "Membership" m
        JOIN "SpaceRole" r ON r.id = m."roleId"
        WHERE m."spaceId" = 1
      $q$, false, true, '')))[1]::text::json
    END AS rows
  ) found
  CROSS JOIN LATERAL json_array_elements(found.rows) AS row_of
)
SELECT json_build_object(
  -- Rows of every table of the v1 but _prisma_migrations.
  'counts', json_build_object(
    'AiProviderConfig', (SELECT count(*) FROM "AiProviderConfig"),
    'Assignee', (SELECT count(*) FROM "Assignee"),
    'Attachment', (SELECT count(*) FROM "Attachment"),
    'Company', (SELECT count(*) FROM "Company"),
    'Setting', (SELECT count(*) FROM "Setting"),
    'SlaPolicy', (SELECT count(*) FROM "SlaPolicy"),
    'SupportType', (SELECT count(*) FROM "SupportType"),
    'SystemModule', (SELECT count(*) FROM "SystemModule"),
    'Ticket', (SELECT count(*) FROM "Ticket"),
    'TicketAssignee', (SELECT count(*) FROM "TicketAssignee"),
    'TicketHistory', (SELECT count(*) FROM "TicketHistory"),
    'TicketNote', (SELECT count(*) FROM "TicketNote"),
    'TicketSupportType', (SELECT count(*) FROM "TicketSupportType"),
    'User', (SELECT count(*) FROM "User"),
    'UserPreference', (SELECT count(*) FROM "UserPreference")
  ),
  -- The code of each case (`code` above), in the order of their ids.
  'tickets', (SELECT coalesce(json_agg(code.code ORDER BY code.id), '[]') FROM code),
  'archived', (
    SELECT coalesce(json_agg(code.code ORDER BY code.id), '[]')
    FROM code JOIN "Ticket" t ON t.id = code.id
    WHERE t."archivedAt" IS NOT NULL
  ),
  -- A fingerprint of each case, by its code: what it says, the catalog entries it names, and the rows
  -- that hang from it. The counts above would not see a row of TicketAssignee, TicketSupportType,
  -- TicketNote or TicketHistory moved to another case, nor a timer left running that stopped; nor a
  -- description, a client reply or a note emptied on the way, nor a date moved one day by a cast
  -- through another time zone. The names go sorted by their nameKey, as the catalogs below.
  -- The rest goes as an md5 per case of a JSON array of the columns it names, in order: JSON writes
  -- dates and timestamps in ISO 8601 whatever the DateStyle of the session, so psql (the suite) and
  -- Prisma (the db-spec) get the same. The columns go one by one, never row(t.*): a column a phase
  -- adds (spaceId and number, 1B) must not change them. A phase that changes or moves one of them
  -- changes these lines in its pull request. People go by username, as the users below. Left out:
  -- updatedAt, which any write moves, and searchText, derived from other columns and free to be
  -- computed again.
  'cases', (
    SELECT coalesce(json_agg(json_build_object(
      'code', code.code,
      'status', t.status,
      'priority', t.priority,
      'company', c.name,
      'module', coalesce(p.name || ' > ', '') || m.name,
      -- What the case says in its own columns; status, priority, company and module go above.
      'contentMd5', md5(json_build_array(
        t.date, t.time, t.description, t."estimatedMinutes", t."spentMinutes", t."timerStartedAt",
        t."dueAt", t."promisedDate", t."resolvedAt", t."aiGenerated", t."customerReply",
        creator.username, t."createdAt", t."lastActivityAt", t."archivedAt"
      )::text),
      'assignees', (
        SELECT coalesce(json_agg(a.name ORDER BY a."nameKey"), '[]')
        FROM "TicketAssignee" ta
        JOIN "Assignee" a ON a.id = ta."assigneeId"
        WHERE ta."ticketId" = t.id
      ),
      'supportTypes', (
        SELECT coalesce(json_agg(s.name ORDER BY s."nameKey"), '[]')
        FROM "TicketSupportType" ts
        JOIN "SupportType" s ON s.id = ts."supportTypeId"
        WHERE ts."ticketId" = t.id
      ),
      'notes', (SELECT count(*) FROM "TicketNote" n WHERE n."ticketId" = t.id),
      -- Text, author and date of each note, in order.
      'notesMd5', (
        SELECT md5(json_agg(json_build_array(n.text, author.username, n."createdAt") ORDER BY n.id)::text)
        FROM "TicketNote" n
        LEFT JOIN "User" author ON author.id = n."authorId"
        WHERE n."ticketId" = t.id
      ),
      'history', (SELECT count(*) FROM "TicketHistory" h WHERE h."ticketId" = t.id),
      -- Each change the history tells, in order: the field, its two values, who and when.
      'historyMd5', (
        SELECT md5(json_agg(json_build_array(h.field, h."oldValue", h."newValue", editor.username, h."createdAt") ORDER BY h.id)::text)
        FROM "TicketHistory" h
        LEFT JOIN "User" editor ON editor.id = h."userId"
        WHERE h."ticketId" = t.id
      ),
      'timerRunning', t."timerStartedAt" IS NOT NULL,
      'archived', t."archivedAt" IS NOT NULL
    ) ORDER BY t.id), '[]')
    FROM "Ticket" t
    JOIN code ON code.id = t.id
    JOIN "Company" c ON c.id = t."companyId"
    LEFT JOIN "SystemModule" m ON m.id = t."moduleId"
    LEFT JOIN "SystemModule" p ON p.id = m."parentId"
    LEFT JOIN "User" creator ON creator.id = t."createdById"
  ),
  -- The last value given by each sequence of the v1: Ticket_id_seq says the code of the next case,
  -- which is never one of a deleted case (space 1 numbers by id after the update: its next case takes
  -- the next id as its number).
  'sequences', (
    SELECT coalesce(json_object_agg(sequencename, last_value ORDER BY sequencename), '{}')
    FROM pg_sequences
    WHERE schemaname = 'public'
      AND sequencename IN (
        'Assignee_id_seq', 'Attachment_id_seq', 'Company_id_seq', 'SupportType_id_seq', 'SystemModule_id_seq',
        'TicketHistory_id_seq', 'TicketNote_id_seq', 'Ticket_id_seq', 'User_id_seq'
      )
  ),
  'attachments', (
    SELECT coalesce(json_agg(json_build_object(
      'id', a.id,
      'case', code.code,
      'filename', a.filename,
      'storedName', a."storedName",
      'mime', a.mime,
      'size', a.size
    ) ORDER BY a.id), '[]')
    FROM "Attachment" a
    JOIN code ON code.id = a."ticketId"
  ),
  -- Applied and finished; a migration rolled back does not count.
  'migrations', (
    SELECT coalesce(json_agg(migration_name ORDER BY migration_name), '[]')
    FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
  ),
  -- What each user may do, and whether they can work. The role of the v1 is a column of "User", read
  -- through to_jsonb(u) as the number of a case in `code`: without that column and without a
  -- membership, a user comes out with no role and inactive, and the comparison fails.
  'users', (
    SELECT coalesce(json_agg(json_build_object(
      'username', u.username,
      'name', u.name,
      'role', coalesce(to_jsonb(u) ->> 'role', membership.role),
      'active', u.active AND coalesce(membership.active, to_jsonb(u) ->> 'role' IS NOT NULL),
      'hasPassword', u."passwordHash" IS NOT NULL
    ) ORDER BY u.username), '[]')
    FROM "User" u
    LEFT JOIN membership ON membership."userId" = u.id
  ),
  'sla', (SELECT coalesce(json_object_agg(priority, hours ORDER BY priority), '{}') FROM "SlaPolicy"),
  -- md5 of each value: the logo is a few KB of base64.
  'settings', (SELECT coalesce(json_object_agg(key, md5(value) ORDER BY key), '{}') FROM "Setting"),
  -- The JSON of each preference as text, byte for byte: the column is `json`, which keeps the text
  -- as it was sent (the order of the keys of an object included), not `jsonb`.
  'preferences', (
    SELECT coalesce(json_agg(json_build_object('user', u.username, 'key', p.key, 'value', p.value::text) ORDER BY u.username, p.key), '[]')
    FROM "UserPreference" p
    JOIN "User" u ON u.id = p."userId"
  ),
  'ai', (
    SELECT coalesce(json_agg(json_build_object(
      'provider', provider,
      'active', active,
      'model', model,
      'baseUrl', "baseUrl",
      'hasKey', "apiKeyEnc" IS NOT NULL
    ) ORDER BY provider), '[]')
    FROM "AiProviderConfig"
  ),
  -- The catalogs as the lists of Configuración name them, inactive entries included.
  'catalogs', json_build_object(
    'companies', (SELECT coalesce(json_agg(json_build_object('name', name, 'active', active) ORDER BY "sortKey"), '[]') FROM "Company"),
    'assignees', (SELECT coalesce(json_agg(json_build_object('name', name, 'active', active) ORDER BY "nameKey"), '[]') FROM "Assignee"),
    'supportTypes', (SELECT coalesce(json_agg(json_build_object('name', name, 'color', color, 'active', active) ORDER BY "nameKey"), '[]') FROM "SupportType"),
    'modules', (
      SELECT coalesce(json_agg(json_build_object(
        'name', coalesce(p.name || ' > ', '') || m.name,
        'active', m.active
      ) ORDER BY coalesce(p."nameKey" || ' > ', '') || m."nameKey"), '[]')
      FROM "SystemModule" m
      LEFT JOIN "SystemModule" p ON p.id = m."parentId"
    )
  )
);
