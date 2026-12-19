use super::{current, inspection::Inspection, verify, ResultOf, Sessions};
use crate::{ssh::SshSession, DbPool};
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::State;

const LIMIT: i64 = 30;
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS inspection_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope BLOB NOT NULL,
        captured INTEGER NOT NULL,
        evidence TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inspection_scope ON inspection_history(scope, id);
";

#[derive(Serialize)]
pub struct Entry {
    pub(super) captured: i64,
    pub(super) evidence: Value,
}

// Use the authenticated connection, never a host, user or fingerprint supplied
// by the webview. Length prefixes keep boundaries unambiguous even for IPv6.
fn scope_key(key: &str, host: &str, port: u16, user: &str, domain: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(port.to_be_bytes());
    for field in [
        key,
        &host.to_ascii_lowercase(),
        user,
        &domain.to_ascii_lowercase(),
    ] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hash.finalize().into()
}

pub(super) fn scope(s: &SshSession, domain: &str) -> ResultOf<[u8; 32]> {
    if !domain.is_empty() {
        crate::permissions::validate_domain(domain).map_err(|_| "unsupported")?;
    }
    let info = &s.connect_info;
    let key = s.verified_key.get().ok_or("expired")?;
    Ok(scope_key(
        key,
        &info.host,
        info.port,
        &info.username,
        domain,
    ))
}

fn append(db: &mut Connection, key: &[u8], captured: i64, data: &str) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute(
        "INSERT INTO inspection_history(scope,captured,evidence) VALUES (?1,?2,?3)",
        params![key, captured, data],
    )?;
    // Order by local insertion, as remote clocks may jump or have second precision.
    tx.execute(
        "DELETE FROM inspection_history WHERE scope=?1 AND id IN (
            SELECT id FROM inspection_history WHERE scope=?1 ORDER BY id DESC LIMIT -1 OFFSET ?2
        )",
        params![key, LIMIT],
    )?;
    tx.commit()
}

pub(super) fn save(
    db: &DbPool,
    s: &SshSession,
    domain: &str,
    captured: i64,
    evidence: &Inspection,
) -> ResultOf<()> {
    let key = scope(s, domain)?;
    // Only the typed summary is persisted. The surrounding report includes
    // a single-use approval and a model payload and must never be serialized here.
    let data = serde_json::to_string(evidence).map_err(|_| "storage")?;
    let mut conn = db.lock().map_err(|_| "storage")?;
    append(&mut conn, &key, captured, &data).map_err(|_| "storage")
}

pub(super) fn list(db: &Connection, key: &[u8]) -> ResultOf<Vec<Entry>> {
    db.execute_batch(SCHEMA).map_err(|_| "storage")?;
    let mut stmt = db.prepare(
        "SELECT captured,evidence FROM inspection_history WHERE scope=?1 ORDER BY id DESC LIMIT ?2"
    ).map_err(|_| "storage")?;
    let rows = stmt
        .query_map(params![key, LIMIT], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|_| "storage")?;
    rows.map(|row| {
        let (captured, raw) = row.map_err(|_| "storage")?;
        let evidence = serde_json::from_str(&raw).map_err(|_| "storage")?;
        Ok(Entry { captured, evidence })
    })
    .collect()
}

fn clear(db: &Connection, key: &[u8]) -> ResultOf<()> {
    db.execute_batch(SCHEMA).map_err(|_| "storage")?;
    db.execute("DELETE FROM inspection_history WHERE scope=?1", [key])
        .map_err(|_| "storage")?;
    Ok(())
}

#[tauri::command]
pub async fn ai_history(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
) -> ResultOf<Vec<Entry>> {
    let s = current(&ssh_mgr, &session_id).await?;
    let key = scope(&s, &domain)?;
    let entries = {
        let conn = db.lock().map_err(|_| "storage")?;
        list(&conn, &key)?
    };
    verify(&ssh_mgr, &session_id, &s).await?;
    Ok(entries)
}

#[tauri::command]
pub async fn ai_clear_history(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
) -> ResultOf<()> {
    let s = current(&ssh_mgr, &session_id).await?;
    let key = scope(&s, &domain)?;
    let conn = db.lock().map_err(|_| "storage")?;
    clear(&conn, &key)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_follows_host_key_and_account_across_reconnects() {
        let key = scope_key("key", "HOST", 22, "Alice", "Example.org");
        assert_eq!(key, scope_key("key", "host", 22, "Alice", "example.org"));
        for other in [
            scope_key("other", "host", 22, "Alice", "example.org"),
            scope_key("key", "host", 222, "Alice", "example.org"),
            scope_key("key", "host", 22, "alice", "example.org"),
            scope_key("key", "host", 22, "Alice", ""),
            scope_key("key", "other", 22, "Alice", "example.org"),
        ] {
            assert_ne!(key, other);
        }
    }

    #[test]
    fn retention_and_clear_are_scoped_and_order_is_local() {
        let mut db = Connection::open_in_memory().unwrap();
        assert!(list(&db, b"a").unwrap().is_empty());
        append(&mut db, b"b", 88, "{}").unwrap();
        for i in 0..LIMIT + 3 {
            append(&mut db, b"a", 100 - i, &format!(r#"{{"index":{i}}}"#)).unwrap();
        }
        let rows = list(&db, b"a").unwrap();
        assert_eq!(rows.len(), LIMIT as usize);
        assert_eq!(rows.first().unwrap().evidence["index"], LIMIT + 2);
        assert_eq!(rows.last().unwrap().captured, 97);
        clear(&db, b"a").unwrap();
        assert!(list(&db, b"a").unwrap().is_empty());
        assert_eq!(list(&db, b"b").unwrap().len(), 1);
    }

    #[test]
    fn invalid_json_is_reported_and_can_be_cleared() {
        let mut db = Connection::open_in_memory().unwrap();
        append(&mut db, b"a", 1, "{").unwrap();
        assert!(matches!(list(&db, b"a"), Err("storage")));
        clear(&db, b"a").unwrap();
        assert!(list(&db, b"a").unwrap().is_empty());
    }
}
