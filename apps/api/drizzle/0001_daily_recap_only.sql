-- Retire weekly subscriptions without enrolling their recipients in the daily recap.
UPDATE subscribers
SET status = 'unsubscribed', confirm_token = NULL
WHERE cadence = 'weekly';
--> statement-breakpoint
ALTER TABLE subscribers DROP COLUMN cadence;
