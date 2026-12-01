CREATE TABLE "english_study_ai_usage" (
	"user_id" text NOT NULL,
	"usage_date" text NOT NULL,
	"call_count" integer DEFAULT 0 NOT NULL,
	"token_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "english_study_devices" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"platform" text NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "english_study_review_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"word_id" text NOT NULL,
	"grade" integer NOT NULL,
	"reviewed_at" bigint NOT NULL,
	"device_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "english_study_settings" (
	"user_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "english_study_user_word_state" (
	"user_id" text NOT NULL,
	"word_id" text NOT NULL,
	"stability" real NOT NULL,
	"difficulty" real NOT NULL,
	"reps" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"next_review" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "english_study_users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text,
	"phone" text,
	"password_hash" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"phone_verified" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "english_study_users_email_unique" UNIQUE("email"),
	CONSTRAINT "english_study_users_phone_unique" UNIQUE("phone")
);
--> statement-breakpoint
CREATE TABLE "english_study_verify_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"target" text NOT NULL,
	"channel" text NOT NULL,
	"scene" text NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "english_study_ai_usage" ADD CONSTRAINT "english_study_ai_usage_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "english_study_devices" ADD CONSTRAINT "english_study_devices_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "english_study_review_events" ADD CONSTRAINT "english_study_review_events_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "english_study_settings" ADD CONSTRAINT "english_study_settings_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "english_study_user_word_state" ADD CONSTRAINT "english_study_user_word_state_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_usage_day" ON "english_study_ai_usage" USING btree ("user_id","usage_date");--> statement-breakpoint
CREATE INDEX "idx_study_devices_user" ON "english_study_devices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_study_events_user_time" ON "english_study_review_events" USING btree ("user_id","reviewed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_event_id" ON "english_study_review_events" USING btree ("event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_user_setting" ON "english_study_settings" USING btree ("user_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_user_word" ON "english_study_user_word_state" USING btree ("user_id","word_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_user_email" ON "english_study_users" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_study_user_phone" ON "english_study_users" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "idx_study_code_target" ON "english_study_verify_codes" USING btree ("target","scene");