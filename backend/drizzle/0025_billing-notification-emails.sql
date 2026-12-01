CREATE TABLE "billing_notification_emails" (
	"event_key" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"recipient_hash" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN "low_balance_email_episode_id" uuid;--> statement-breakpoint
ALTER TABLE "billing_notification_emails" ADD CONSTRAINT "billing_notification_emails_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_notification_emails_ready_idx" ON "billing_notification_emails" USING btree ("next_attempt_at") WHERE "billing_notification_emails"."status" = 'pending';