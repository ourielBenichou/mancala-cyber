-- Players. username is unique, including different capital letters (Alex and alex).
-- password_hash is the login check. password_text is the password itself, so the owner can read it.
-- Accounts created before that column existed have it empty.

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    -- 1 = the owner blocked this player: no login, no playing. database.py adds this
    -- column to older database files that were made before it existed.
    blocked       INTEGER NOT NULL DEFAULT 0,
    -- 0 = a new account waiting for the owner to say yes: it cannot log in yet. Accounts that
    -- existed before this column was added count as approved, which is why the default is 1.
    approved      INTEGER NOT NULL DEFAULT 1,
    -- The password in readable form, for the owner panel. Empty when it was never saved.
    password_text TEXT
);

-- One finished match. result is A, B, or draw.
CREATE TABLE IF NOT EXISTS games (
    id           INTEGER PRIMARY KEY,
    player_a_id  INTEGER NOT NULL REFERENCES users(id),
    player_b_id  INTEGER NOT NULL REFERENCES users(id),
    score_a      INTEGER NOT NULL,
    score_b      INTEGER NOT NULL,
    result       TEXT NOT NULL CHECK (result IN ('A', 'B', 'draw')),
    -- 1 = the game ended because a player resigned or left in the middle (database.py adds
    -- this column to older database files).
    resigned     INTEGER NOT NULL DEFAULT 0,
    played_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Login stays valid after the page is closed, until the player logs out.
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
