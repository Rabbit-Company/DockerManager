-- A direct transfer between two hosts uses no backup destination.
ALTER TABLE stack_moves ALTER COLUMN destination_id DROP NOT NULL;
