-- 20261209120000_spaces let the default of the column date space 1, in the time zone of the server, and
-- every date of the application is in UTC: the console could say the day before, or the one after.
UPDATE "Space"
SET "createdAt" = "createdAt" AT TIME ZONE current_setting('TimeZone') AT TIME ZONE 'UTC'
WHERE "id" = 1;
