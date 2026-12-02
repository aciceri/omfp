//! Web Push state (DMN-920, PRT-242): the VAPID key and the devices' push subscriptions.

use rusqlite::{OptionalExtension, params};

use super::{Result, Store, query_all};

/// A device's push subscription (PRT-242): its push service endpoint and keys (unpadded base64url, as the browser
/// gives them).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSubscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub label: Option<String>,
    /// Unix milliseconds of the first subscription of this endpoint.
    pub created_at: i64,
}

impl Store {
    /// The VAPID key (PKCS#8), if one was kept.
    pub fn push_key(&self) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn()
            .query_row("SELECT pkcs8 FROM push_key WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()?)
    }

    /// Keeps `pkcs8` as the VAPID key unless one is kept already; answers the kept one.
    pub fn insert_push_key(&self, pkcs8: &[u8]) -> Result<Vec<u8>> {
        let conn = self.conn();
        conn.execute(
            "INSERT OR IGNORE INTO push_key (id, pkcs8) VALUES (1, ?1)",
            [pkcs8],
        )?;
        Ok(
            conn.query_row("SELECT pkcs8 FROM push_key WHERE id = 1", [], |row| {
                row.get(0)
            })?,
        )
    }

    /// Adds a subscription, or replaces the keys and label of the one of the same endpoint, which keeps its
    /// `created_at`.
    pub fn push_subscribe(&self, subscription: &PushSubscription) -> Result<()> {
        self.conn().execute(
            "INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
                 label = excluded.label",
            params![
                subscription.endpoint,
                subscription.p256dh,
                subscription.auth,
                subscription.label,
                subscription.created_at
            ],
        )?;
        Ok(())
    }

    /// Removes the subscription of `endpoint`; `false` when there was none.
    pub fn push_unsubscribe(&self, endpoint: &str) -> Result<bool> {
        Ok(self.conn().execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ?1",
            [endpoint],
        )? > 0)
    }

    /// Every subscription, the newest first.
    pub fn push_subscriptions(&self) -> Result<Vec<PushSubscription>> {
        query_all(
            &self.conn(),
            "SELECT endpoint, p256dh, auth, label, created_at FROM push_subscriptions
             ORDER BY created_at DESC, rowid DESC",
            [],
            |row| {
                Ok(PushSubscription {
                    endpoint: row.get(0)?,
                    p256dh: row.get(1)?,
                    auth: row.get(2)?,
                    label: row.get(3)?,
                    created_at: row.get(4)?,
                })
            },
        )
    }
}
