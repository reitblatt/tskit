-- tskit schema (sqlite)
CREATE TABLE IF NOT EXISTS "tskit_migrations" (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
-- 0001_init
CREATE TABLE "tskit_items" ("ref" TEXT NOT NULL, "sent_version" TEXT, "sent_seq" INTEGER, "queued_gen" INTEGER NOT NULL DEFAULT 0, "done_gen" INTEGER NOT NULL DEFAULT 0, "rejected_at" TEXT, "updated_at" TEXT NOT NULL, "next_attempt_at" INTEGER NOT NULL DEFAULT 0, "claimed_until" INTEGER, "attempts" INTEGER NOT NULL DEFAULT 0, "last_error" TEXT, PRIMARY KEY ("ref"));
CREATE INDEX "tskit_items_due" ON "tskit_items" ("next_attempt_at") WHERE queued_gen > done_gen;
CREATE TABLE "tskit_webhook_events" ("id" TEXT NOT NULL, "event_id" TEXT NOT NULL, "hash" TEXT NOT NULL, "delivery_id" TEXT, "kind" TEXT NOT NULL, "ref" TEXT, "body" TEXT NOT NULL, "signature" TEXT, "received_at" INTEGER NOT NULL, "processed_at" INTEGER, "outcome" TEXT, "error" TEXT, "banked" TEXT, PRIMARY KEY ("id"));
CREATE INDEX "tskit_webhook_events_hash" ON "tskit_webhook_events" ("hash");
CREATE INDEX "tskit_webhook_events_event_id" ON "tskit_webhook_events" ("event_id");
CREATE INDEX "tskit_webhook_events_delivery_id" ON "tskit_webhook_events" ("delivery_id");
CREATE INDEX "tskit_webhook_events_received_at" ON "tskit_webhook_events" ("received_at");
CREATE TABLE "tskit_enforcements" ("id" TEXT NOT NULL, "ref" TEXT NOT NULL, "effect" TEXT NOT NULL, "coop_action_id" TEXT, "policies" TEXT NOT NULL, "decided_by" TEXT NOT NULL, "actor" TEXT, "reason" TEXT, "subject" TEXT, "state" TEXT, "appealable" INTEGER NOT NULL, "banked" TEXT, "event_hashes" TEXT, "created_at" TEXT NOT NULL, "reversed_at" TEXT, "seq" INTEGER NOT NULL, "reversed_seq" INTEGER, PRIMARY KEY ("id"));
CREATE INDEX "tskit_enforcements_ref" ON "tskit_enforcements" ("ref");
CREATE INDEX "tskit_enforcements_subject" ON "tskit_enforcements" ("subject");
CREATE TABLE "tskit_reports" ("id" TEXT NOT NULL, "reporter" TEXT NOT NULL, "target" TEXT NOT NULL, "policy" TEXT NOT NULL, "details" TEXT NOT NULL, "status" TEXT NOT NULL, "coop_report_id" TEXT, "resolution" TEXT, "created_at" TEXT NOT NULL, "resolved_at" TEXT, "payload" TEXT NOT NULL, "next_attempt_at" INTEGER NOT NULL, "claimed_until" INTEGER, "attempts" INTEGER NOT NULL DEFAULT 0, "last_error" TEXT, PRIMARY KEY ("id"));
CREATE INDEX "tskit_reports_due" ON "tskit_reports" ("next_attempt_at") WHERE status = 'pending';
CREATE INDEX "tskit_reports_reporter_created_at" ON "tskit_reports" ("reporter", "created_at");
CREATE INDEX "tskit_reports_target_status" ON "tskit_reports" ("target", "status");
CREATE UNIQUE INDEX "tskit_reports_open_reporter_target" ON "tskit_reports" ("reporter", "target") WHERE status IN ('pending', 'submitted');
CREATE TABLE "tskit_appeals" ("id" TEXT NOT NULL, "enforcement_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "reason" TEXT NOT NULL, "status" TEXT NOT NULL, "created_at" TEXT NOT NULL, "decided_at" TEXT, "payload" TEXT NOT NULL, "coop_appeal_id" TEXT, "next_attempt_at" INTEGER NOT NULL, "claimed_until" INTEGER, "attempts" INTEGER NOT NULL DEFAULT 0, "last_error" TEXT, PRIMARY KEY ("id"));
CREATE INDEX "tskit_appeals_due" ON "tskit_appeals" ("next_attempt_at") WHERE status = 'pending';
CREATE UNIQUE INDEX "tskit_appeals_enforcement_id" ON "tskit_appeals" ("enforcement_id");
CREATE INDEX "tskit_appeals_user_id" ON "tskit_appeals" ("user_id");
CREATE TABLE "tskit_notifications" ("id" TEXT NOT NULL, "seq" INTEGER NOT NULL, "user_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "message" TEXT NOT NULL, "link" TEXT, "ref" TEXT, "created_at" TEXT NOT NULL, "read_at" TEXT, PRIMARY KEY ("id"));
CREATE INDEX "tskit_notifications_user_id_seq" ON "tskit_notifications" ("user_id", "seq");
CREATE INDEX "tskit_notifications_user_id_read_at" ON "tskit_notifications" ("user_id", "read_at");
INSERT INTO "tskit_migrations" (id, applied_at) VALUES ('0001_init', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
