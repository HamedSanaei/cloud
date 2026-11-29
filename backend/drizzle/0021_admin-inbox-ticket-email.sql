CREATE TABLE "admin_inbox_reads" (
	"admin_id" uuid NOT NULL,
	"kind" varchar(16) NOT NULL,
	"item_id" uuid NOT NULL,
	"seen_through" timestamp with time zone NOT NULL,
	CONSTRAINT "admin_inbox_reads_admin_id_kind_item_id_pk" PRIMARY KEY("admin_id","kind","item_id")
);
--> statement-breakpoint
CREATE TABLE "ticket_created_emails" (
	"ticket_id" uuid NOT NULL,
	"recipient" text NOT NULL,
	"status" varchar(30) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_created_emails_ticket_id_recipient_pk" PRIMARY KEY("ticket_id","recipient")
);
--> statement-breakpoint
ALTER TABLE "admin_inbox_reads" ADD CONSTRAINT "admin_inbox_reads_admin_id_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_created_emails" ADD CONSTRAINT "ticket_created_emails_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_created_emails_ready_idx" ON "ticket_created_emails" USING btree ("next_attempt_at") WHERE "ticket_created_emails"."status" = 'pending';
--> statement-breakpoint
INSERT INTO settings (key, value) VALUES ('admin.inbox.started', 'true'::jsonb) ON CONFLICT DO NOTHING;
