-- tskit schema (sqlite)
CREATE TABLE IF NOT EXISTS "tskit_migrations" (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
-- 0001_init
CREATE TABLE "tskit_outbox" ("id" TEXT NOT NULL UNIQUE, "pos" INTEGER PRIMARY KEY AUTOINCREMENT, "seq" INTEGER NOT NULL, "kind" TEXT NOT NULL, "order_key" TEXT NOT NULL, "ref_id" TEXT, "payload" TEXT NOT NULL, "status" TEXT NOT NULL, "attempts" INTEGER NOT NULL, "next_attempt_at" INTEGER NOT NULL, "lease_until" INTEGER NOT NULL DEFAULT 0, "claim_token" TEXT, "last_error" TEXT, "created_at" TEXT NOT NULL, "delivered_at" TEXT, "by_effect" INTEGER NOT NULL);
CREATE UNIQUE INDEX "tskit_outbox_pos" ON "tskit_outbox" ("pos");
CREATE INDEX "tskit_outbox_pending_order_key_pos" ON "tskit_outbox" ("order_key", "pos") WHERE status = 'pending';
CREATE INDEX "tskit_outbox_status_next_attempt_at" ON "tskit_outbox" ("status", "next_attempt_at");
CREATE INDEX "tskit_outbox_status_delivered_at" ON "tskit_outbox" ("status", "delivered_at");
CREATE TABLE "tskit_webhook_events" ("id" TEXT NOT NULL, "event_id" TEXT NOT NULL, "hash" TEXT NOT NULL, "delivery_id" TEXT, "kind" TEXT NOT NULL, "ref" TEXT, "body" TEXT NOT NULL, "signature" TEXT, "received_at" INTEGER NOT NULL, "processed_at" INTEGER, "outcome" TEXT, "error" TEXT, "banked" TEXT, PRIMARY KEY (id));
CREATE INDEX "tskit_webhook_events_hash" ON "tskit_webhook_events" ("hash");
CREATE INDEX "tskit_webhook_events_event_id" ON "tskit_webhook_events" ("event_id");
CREATE INDEX "tskit_webhook_events_delivery_id" ON "tskit_webhook_events" ("delivery_id");
CREATE INDEX "tskit_webhook_events_received_at" ON "tskit_webhook_events" ("received_at");
CREATE TABLE "tskit_enforcements" ("id" TEXT NOT NULL, "ref" TEXT NOT NULL, "effect" TEXT NOT NULL, "coop_action_id" TEXT, "policies" TEXT NOT NULL, "decided_by" TEXT NOT NULL, "actor" TEXT, "reason" TEXT, "subject" TEXT, "state" TEXT, "appealable" INTEGER NOT NULL, "banked" TEXT, "event_hashes" TEXT, "created_at" TEXT NOT NULL, "reversed_at" TEXT, "seq" INTEGER NOT NULL, "reversed_seq" INTEGER, PRIMARY KEY (id));
CREATE INDEX "tskit_enforcements_ref" ON "tskit_enforcements" ("ref");
CREATE INDEX "tskit_enforcements_subject" ON "tskit_enforcements" ("subject");
CREATE TABLE "tskit_reports" ("id" TEXT NOT NULL, "reporter" TEXT NOT NULL, "target" TEXT NOT NULL, "policy" TEXT NOT NULL, "details" TEXT NOT NULL, "status" TEXT NOT NULL, "coop_report_id" TEXT, "resolution" TEXT, "created_at" TEXT NOT NULL, "resolved_at" TEXT, PRIMARY KEY (id));
CREATE INDEX "tskit_reports_reporter_created_at" ON "tskit_reports" ("reporter", "created_at");
CREATE INDEX "tskit_reports_target_status" ON "tskit_reports" ("target", "status");
CREATE UNIQUE INDEX "tskit_reports_open_reporter_target" ON "tskit_reports" ("reporter", "target") WHERE status IN ('pending', 'submitted');
CREATE TABLE "tskit_appeals" ("id" TEXT NOT NULL, "enforcement_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "reason" TEXT NOT NULL, "status" TEXT NOT NULL, "created_at" TEXT NOT NULL, "decided_at" TEXT, PRIMARY KEY (id));
CREATE UNIQUE INDEX "tskit_appeals_enforcement_id" ON "tskit_appeals" ("enforcement_id");
CREATE INDEX "tskit_appeals_user_id" ON "tskit_appeals" ("user_id");
CREATE TABLE "tskit_notifications" ("id" TEXT NOT NULL, "seq" INTEGER NOT NULL, "user_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "message" TEXT NOT NULL, "link" TEXT, "ref" TEXT, "created_at" TEXT NOT NULL, "read_at" TEXT, PRIMARY KEY (id));
CREATE INDEX "tskit_notifications_user_id_seq" ON "tskit_notifications" ("user_id", "seq");
CREATE INDEX "tskit_notifications_user_id_read_at" ON "tskit_notifications" ("user_id", "read_at");
INSERT INTO "tskit_migrations" (id, applied_at) VALUES ('0001_init', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
