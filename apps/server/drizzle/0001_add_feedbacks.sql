CREATE TABLE "english_study_feedbacks" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"category" text NOT NULL,
	"content" text NOT NULL,
	"contact" text,
	"app_version" text,
	"os" text,
	"current_book" text,
	"diagnostics" text,
	"status" text DEFAULT 'new' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "english_study_feedbacks" ADD CONSTRAINT "english_study_feedbacks_user_id_english_study_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."english_study_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_study_feedback_created" ON "english_study_feedbacks" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_study_feedback_user" ON "english_study_feedbacks" USING btree ("user_id");
