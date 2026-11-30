-- §10 A2/A3: layer 1's two halves, and the question's translation for keyword search (ASK_HYBRID). Rows logged
-- before this migration keep NULL: those values were never computed for them.
ALTER TABLE "queries" ADD COLUMN "top_article" real;--> statement-breakpoint
ALTER TABLE "queries" ADD COLUMN "top_decision" real;--> statement-breakpoint
ALTER TABLE "queries" ADD COLUMN "translated_question" text;--> statement-breakpoint
ALTER TABLE "queries" ADD COLUMN "translation_model" text;