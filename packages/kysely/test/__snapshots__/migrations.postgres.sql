-- tskit schema (postgres)
CREATE TABLE IF NOT EXISTS "tskit_migrations" (id text PRIMARY KEY, applied_at text NOT NULL);
-- 0001_init
CREATE TABLE "tskit_items" ("ref" text NOT NULL, "sent_version" text, "sent_seq" bigint, "queued_gen" bigint NOT NULL DEFAULT 0, "done_gen" bigint NOT NULL DEFAULT 0, "rejected_at" text COLLATE "C", "updated_at" text COLLATE "C" NOT NULL, "next_attempt_at" bigint NOT NULL DEFAULT 0, "claimed_until" bigint, "attempts" integer NOT NULL DEFAULT 0, "last_error" text, PRIMARY KEY ("ref"));
CREATE INDEX "tskit_items_due" ON "tskit_items" ("next_attempt_at") WHERE queued_gen > done_gen;
CREATE TABLE "tskit_webhook_events" ("id" text NOT NULL, "event_id" text NOT NULL, "hash" text NOT NULL, "delivery_id" text, "kind" text NOT NULL, "ref" text, "body" text NOT NULL, "signature" text, "received_at" bigint NOT NULL, "processed_at" bigint, "outcome" text, "error" text, "banked" text, PRIMARY KEY ("id"));
CREATE INDEX "tskit_webhook_events_hash" ON "tskit_webhook_events" ("hash");
CREATE INDEX "tskit_webhook_events_event_id" ON "tskit_webhook_events" ("event_id");
CREATE INDEX "tskit_webhook_events_delivery_id" ON "tskit_webhook_events" ("delivery_id");
CREATE INDEX "tskit_webhook_events_received_at" ON "tskit_webhook_events" ("received_at");
CREATE TABLE "tskit_enforcements" ("id" text NOT NULL, "ref" text NOT NULL, "effect" text NOT NULL, "coop_action_id" text, "policies" text NOT NULL, "decided_by" text NOT NULL, "actor" text, "reason" text, "subject" text, "state" text, "appealable" boolean NOT NULL, "banked" text, "event_hashes" text, "created_at" text COLLATE "C" NOT NULL, "reversed_at" text COLLATE "C", "seq" bigint NOT NULL, "reversed_seq" bigint, PRIMARY KEY ("id"));
CREATE INDEX "tskit_enforcements_ref" ON "tskit_enforcements" ("ref");
CREATE INDEX "tskit_enforcements_subject" ON "tskit_enforcements" ("subject");
CREATE TABLE "tskit_reports" ("id" text NOT NULL, "reporter" text NOT NULL, "target" text NOT NULL, "policy" text NOT NULL, "details" text NOT NULL, "status" text NOT NULL, "coop_report_id" text, "resolution" text, "created_at" text COLLATE "C" NOT NULL, "resolved_at" text COLLATE "C", "payload" text NOT NULL, "next_attempt_at" bigint NOT NULL, "claimed_until" bigint, "attempts" integer NOT NULL DEFAULT 0, "last_error" text, PRIMARY KEY ("id"));
CREATE INDEX "tskit_reports_due" ON "tskit_reports" ("next_attempt_at") WHERE status = 'pending';
CREATE INDEX "tskit_reports_reporter_created_at" ON "tskit_reports" ("reporter", "created_at");
CREATE INDEX "tskit_reports_target_status" ON "tskit_reports" ("target", "status");
CREATE UNIQUE INDEX "tskit_reports_open_reporter_target" ON "tskit_reports" ("reporter", "target") WHERE status IN ('pending', 'submitted');
CREATE TABLE "tskit_appeals" ("id" text NOT NULL, "enforcement_id" text NOT NULL, "user_id" text NOT NULL, "reason" text NOT NULL, "status" text NOT NULL, "created_at" text COLLATE "C" NOT NULL, "decided_at" text COLLATE "C", "payload" text NOT NULL, "coop_appeal_id" text, "next_attempt_at" bigint NOT NULL, "claimed_until" bigint, "attempts" integer NOT NULL DEFAULT 0, "last_error" text, PRIMARY KEY ("id"));
CREATE INDEX "tskit_appeals_due" ON "tskit_appeals" ("next_attempt_at") WHERE status = 'pending';
CREATE UNIQUE INDEX "tskit_appeals_enforcement_id" ON "tskit_appeals" ("enforcement_id");
CREATE INDEX "tskit_appeals_user_id" ON "tskit_appeals" ("user_id");
CREATE TABLE "tskit_notifications" ("id" text NOT NULL, "seq" bigint NOT NULL, "user_id" text NOT NULL, "kind" text NOT NULL, "message" text NOT NULL, "link" text, "ref" text, "created_at" text COLLATE "C" NOT NULL, "read_at" text COLLATE "C", PRIMARY KEY ("id"));
CREATE INDEX "tskit_notifications_user_id_seq" ON "tskit_notifications" ("user_id", "seq");
CREATE INDEX "tskit_notifications_user_id_read_at" ON "tskit_notifications" ("user_id", "read_at");
INSERT INTO "tskit_migrations" (id, applied_at) VALUES ('0001_init', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
