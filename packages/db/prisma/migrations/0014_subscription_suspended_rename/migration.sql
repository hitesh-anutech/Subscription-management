-- Migration 0014: Rename subscription lifecycle status "Inactive" -> "Suspended"
--
-- The "Inactive" lifecycle status is renamed to "Suspended" to better describe a
-- temporarily paused (reversible) subscription. Renaming the enum VALUE preserves
-- every existing row automatically — no data backfill is needed, and the stored
-- value for previously-Inactive subscriptions becomes 'Suspended'.
--
-- Behaviour change (application layer): Suspended subscriptions now appear in the
-- default subscriptions list, while Cancelled subscriptions are hidden by default.

ALTER TYPE "SubscriptionLifecycleStatus" RENAME VALUE 'Inactive' TO 'Suspended';
