-- Web Push (DMN-920, PRT-242): the daemon's VAPID key, generated once (PKCS#8, one row), and the push subscriptions of
-- the devices it pushes to, one per endpoint.

CREATE TABLE push_key (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    pkcs8 BLOB NOT NULL
);

CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT,
    created_at INTEGER NOT NULL
);
