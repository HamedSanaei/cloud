CREATE TABLE "server_activation_emails" (
	"server_id" uuid PRIMARY KEY NOT NULL,
	"recipient_hash" text NOT NULL,
	"details" jsonb NOT NULL,
	"status" varchar(32) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "server_activation_emails" ADD CONSTRAINT "server_activation_emails_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "server_activation_emails_ready_idx" ON "server_activation_emails" USING btree ("next_attempt_at") WHERE "server_activation_emails"."status" = 'pending';