-- tskit schema (postgres)
CREATE TABLE IF NOT EXISTS "tskit_migrations" (id text PRIMARY KEY, applied_at text NOT NULL);
-- 0001_init
CREATE TABLE "tskit_outbox" ("id" text NOT NULL, "pos" bigint GENERATED ALWAYS AS IDENTITY NOT NULL, "seq" bigint NOT NULL, "kind" text NOT NULL, "order_key" text NOT NULL, "ref_id" text, "payload" text NOT NULL, "status" text NOT NULL, "attempts" integer NOT NULL, "next_attempt_at" bigint NOT NULL, "lease_until" bigint NOT NULL DEFAULT 0, "claim_token" text, "last_error" text, "created_at" text COLLATE "C" NOT NULL, "delivered_at" text COLLATE "C", "by_effect" boolean NOT NULL, PRIMARY KEY (id));
CREATE UNIQUE INDEX "tskit_outbox_pos" ON "tskit_outbox" ("pos");
CREATE INDEX "tskit_outbox_pending_order_key_pos" ON "tskit_outbox" ("order_key", "pos") WHERE status = 'pending';
CREATE INDEX "tskit_outbox_status_next_attempt_at" ON "tskit_outbox" ("status", "next_attempt_at");
CREATE INDEX "tskit_outbox_status_delivered_at" ON "tskit_outbox" ("status", "delivered_at");
CREATE TABLE "tskit_webhook_events" ("id" text NOT NULL, "event_id" text NOT NULL, "hash" text NOT NULL, "delivery_id" text, "kind" text NOT NULL, "ref" text, "body" text NOT NULL, "signature" text, "received_at" bigint NOT NULL, "processed_at" bigint, "outcome" text, "error" text, "banked" text, PRIMARY KEY (id));
CREATE INDEX "tskit_webhook_events_hash" ON "tskit_webhook_events" ("hash");
CREATE INDEX "tskit_webhook_events_event_id" ON "tskit_webhook_events" ("event_id");
CREATE INDEX "tskit_webhook_events_delivery_id" ON "tskit_webhook_events" ("delivery_id");
CREATE INDEX "tskit_webhook_events_received_at" ON "tskit_webhook_events" ("received_at");
CREATE TABLE "tskit_enforcements" ("id" text NOT NULL, "ref" text NOT NULL, "effect" text NOT NULL, "coop_action_id" text, "policies" text NOT NULL, "decided_by" text NOT NULL, "actor" text, "reason" text, "subject" text, "state" text, "appealable" boolean NOT NULL, "banked" text, "event_hashes" text, "created_at" text COLLATE "C" NOT NULL, "reversed_at" text COLLATE "C", "seq" bigint NOT NULL, "reversed_seq" bigint, PRIMARY KEY (id));
CREATE INDEX "tskit_enforcements_ref" ON "tskit_enforcements" ("ref");
CREATE INDEX "tskit_enforcements_subject" ON "tskit_enforcements" ("subject");
CREATE TABLE "tskit_reports" ("id" text NOT NULL, "reporter" text NOT NULL, "target" text NOT NULL, "policy" text NOT NULL, "details" text NOT NULL, "status" text NOT NULL, "coop_report_id" text, "resolution" text, "created_at" text COLLATE "C" NOT NULL, "resolved_at" text COLLATE "C", PRIMARY KEY (id));
CREATE INDEX "tskit_reports_reporter_created_at" ON "tskit_reports" ("reporter", "created_at");
CREATE INDEX "tskit_reports_target_status" ON "tskit_reports" ("target", "status");
CREATE UNIQUE INDEX "tskit_reports_open_reporter_target" ON "tskit_reports" ("reporter", "target") WHERE status IN ('pending', 'submitted');
CREATE TABLE "tskit_appeals" ("id" text NOT NULL, "enforcement_id" text NOT NULL, "user_id" text NOT NULL, "reason" text NOT NULL, "status" text NOT NULL, "created_at" text COLLATE "C" NOT NULL, "decided_at" text COLLATE "C", PRIMARY KEY (id));
CREATE UNIQUE INDEX "tskit_appeals_enforcement_id" ON "tskit_appeals" ("enforcement_id");
CREATE INDEX "tskit_appeals_user_id" ON "tskit_appeals" ("user_id");
CREATE TABLE "tskit_notifications" ("id" text NOT NULL, "seq" bigint NOT NULL, "user_id" text NOT NULL, "kind" text NOT NULL, "message" text NOT NULL, "link" text, "ref" text, "created_at" text COLLATE "C" NOT NULL, "read_at" text COLLATE "C", PRIMARY KEY (id));
CREATE INDEX "tskit_notifications_user_id_seq" ON "tskit_notifications" ("user_id", "seq");
CREATE INDEX "tskit_notifications_user_id_read_at" ON "tskit_notifications" ("user_id", "read_at");
INSERT INTO "tskit_migrations" (id, applied_at) VALUES ('0001_init', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
