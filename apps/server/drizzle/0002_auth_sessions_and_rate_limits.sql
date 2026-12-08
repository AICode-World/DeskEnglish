ALTER TABLE "english_study_users"
  ADD COLUMN IF NOT EXISTS "token_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint

CREATE TABLE "english_study_auth_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"device_id" text NOT NULL,
	"refresh_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "english_study_auth_sessions"
  ADD CONSTRAINT "english_study_auth_sessions_user_id_english_study_users_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id")
  ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_study_sessions_user" ON "english_study_auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_study_sessions_expiry" ON "english_study_auth_sessions" USING btree ("expires_at");--> statement-breakpoint

CREATE TABLE "english_study_auth_rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_study_auth_rate_window" ON "english_study_auth_rate_limits" USING btree ("window_started_at");
