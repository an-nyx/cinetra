-- Personal activity time for library "Updated" sorting. Writes only the new column; every existing column
-- (statuses, completion boundaries, updatedAt, positions, checkpoints) and every watch/unwatch record is left as is.
--
-- 1. Add the column without a default, so no row ever receives the migration's execution time.
ALTER TABLE "Show" ADD COLUMN "lastActivityAt" TIMESTAMP(3);

-- 2. Backfill each show from timestamps that record the user's own actions only: when it was added, its latest
--    episode watch record, its latest unwatch record and a Completed chosen by hand. updatedAt and
--    completedMonitorFrom are not used: automatic statuses and rematches also write them. GREATEST ignores NULLs,
--    and createdAt is never NULL, so every row gets a real historical time.
UPDATE "Show" AS s
SET "lastActivityAt" = GREATEST(
  s."createdAt",
  (SELECT MAX(w."watchedAt") FROM "EpisodeWatch" AS w WHERE w."showId" = s."id"),
  (SELECT MAX(u."createdAt") FROM "EpisodeUnwatch" AS u WHERE u."showId" = s."id"),
  s."manualCompletedAt"
);

-- 3. Only now: shows created from here on start at their creation time.
ALTER TABLE "Show" ALTER COLUMN "lastActivityAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Show" ALTER COLUMN "lastActivityAt" SET NOT NULL;
