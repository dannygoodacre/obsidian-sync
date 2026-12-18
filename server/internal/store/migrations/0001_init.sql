CREATE TABLE meta (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL
);
INSERT INTO meta (id, seq) VALUES (1, 0);

CREATE TABLE blobs (
  hash    TEXT PRIMARY KEY,
  data    BLOB NOT NULL,
  size    INTEGER NOT NULL,
  touched INTEGER NOT NULL
);

CREATE TABLE files (
  path    TEXT PRIMARY KEY,
  hash    TEXT REFERENCES blobs(hash),
  seq     INTEGER NOT NULL UNIQUE,
  device  TEXT NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX files_seq ON files(seq);
CREATE INDEX files_path_nocase ON files(path COLLATE NOCASE);
