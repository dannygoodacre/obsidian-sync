-- SQLite can't add a column with a non-constant default, so add it with a
-- constant, then give the single meta row a random epoch (I10).
ALTER TABLE meta ADD COLUMN epoch TEXT NOT NULL DEFAULT '';
UPDATE meta SET epoch = lower(hex(randomblob(16)));
