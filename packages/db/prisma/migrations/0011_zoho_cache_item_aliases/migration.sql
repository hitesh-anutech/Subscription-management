-- Migration 0011: Add item-matching aliases to zoho_cache
-- alias_names:    alternate/old item names that should still match this item during import
-- alias_item_ids: alternate/old Zoho item_ids (e.g. when an item was re-created with a new id)
-- Both apply to item-type cache rows; they let subscription import match a renamed/re-created
-- Zoho item to an existing subscription instead of reporting "No Sub".
ALTER TABLE "zoho_cache"
  ADD COLUMN IF NOT EXISTS "alias_names"    TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "alias_item_ids" TEXT[] NOT NULL DEFAULT '{}';
