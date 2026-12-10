CREATE TABLE "clubs" (
	"id" text PRIMARY KEY NOT NULL,
	"sport" text,
	"name" text,
	"ticker" text,
	"league" text,
	"tier" integer,
	"hc_asset" text,
	"active" boolean
);
--> statement-breakpoint
CREATE TABLE "fixtures" (
	"id" text PRIMARY KEY NOT NULL,
	"sport" text,
	"home" text,
	"away" text,
	"start_ts" timestamp with time zone,
	"status" text
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"month" text,
	"club_id" text,
	"volume_30d" numeric,
	"vote_pct" numeric,
	"auction_px_hype" numeric
);
--> statement-breakpoint
CREATE TABLE "pushes" (
	"ts" timestamp with time zone,
	"venue" text,
	"club_id" text,
	"px" numeric,
	"status" text
);
--> statement-breakpoint
CREATE TABLE "ratings" (
	"club_id" text,
	"ts" timestamp with time zone,
	"rating" numeric,
	"form_price" numeric,
	"result_id" text
);
--> statement-breakpoint
CREATE TABLE "result_obs" (
	"fixture_id" text,
	"source" text,
	"home_score" integer,
	"away_score" integer,
	"status" text,
	"seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "results" (
	"fixture_id" text PRIMARY KEY NOT NULL,
	"home_score" integer,
	"away_score" integer,
	"status" text,
	"quorum_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"note" text
);
