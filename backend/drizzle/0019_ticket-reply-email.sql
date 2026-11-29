CREATE TABLE "ticket_reply_emails" (
	"reply_id" uuid PRIMARY KEY NOT NULL,
	"recipient_hash" text NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ticket_reply_emails" ADD CONSTRAINT "ticket_reply_emails_reply_id_ticket_replies_id_fk" FOREIGN KEY ("reply_id") REFERENCES "public"."ticket_replies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_reply_emails_ready_idx" ON "ticket_reply_emails" USING btree ("next_attempt_at") WHERE "ticket_reply_emails"."status" = 'pending';