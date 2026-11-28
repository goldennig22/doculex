-- §10 B21: where a question came from. Rows logged before this migration stay NULL: eval runs and API traffic were
-- mixed and can't be told apart, so no value is guessed for them. The default applies to new rows only
-- (ADD COLUMN … DEFAULT would have written 'api' into every existing row).
CREATE TYPE "public"."query_source" AS ENUM('api', 'eval');--> statement-breakpoint
ALTER TABLE "queries" ADD COLUMN "source" "query_source";--> statement-breakpoint
ALTER TABLE "queries" ALTER COLUMN "source" SET DEFAULT 'api';
