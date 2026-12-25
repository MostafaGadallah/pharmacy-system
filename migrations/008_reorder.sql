-- Reorder points per item. A fast mover and a dead item cannot share one rule, so the
-- minimum and the order quantity live on the item, set by the purchasing person or the owner.
ALTER TABLE items ADD COLUMN reorder_min INTEGER;
ALTER TABLE items ADD COLUMN reorder_qty INTEGER;
INSERT INTO settings (key, value) VALUES ('reorder_email_to', '');
