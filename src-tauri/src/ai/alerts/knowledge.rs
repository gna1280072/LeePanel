use super::{incident, load, Event};
use crate::{
    ai::{chat::check_text, current, history, verify, ResultOf, Sessions},
    DbPool,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

// A case outlives the rolling alert journal. Only its anchor and manually
// entered text are retained. Neither full inspections nor AI output are copied.
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS ops_cases (
    scope BLOB NOT NULL,
    anchor TEXT NOT NULL,
    revision TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    solution TEXT NOT NULL,
    PRIMARY KEY(scope, anchor)
)";
const CAP: usize = 200;

#[derive(Serialize)]
pub struct Case {
    event: Event,
    revision: String,
    title: String,
    solution: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Operation {
    List,
    Create {
        event: Event,
        title: String,
        solution: String,
    },
    Edit {
        revision: String,
        title: String,
        solution: String,
    },
    Delete {
        revision: String,
    },
}

fn validate(title: &str, solution: &str) -> ResultOf<()> {
    if title.contains(['\r', '\n']) {
        return Err("sensitive");
    }
    check_text(title, 80)?;
    check_text(solution, 1200)
}

fn list(conn: &Connection, scope: &[u8]) -> ResultOf<Vec<Case>> {
    let mut query=conn.prepare("SELECT anchor,revision,title,solution FROM ops_cases WHERE scope=?1 ORDER BY rowid DESC").map_err(|_|"storage")?;
    let mut rows = query.query([scope]).map_err(|_| "storage")?;
    let mut cases = Vec::new();
    while let Some(row) = rows.next().map_err(|_| "storage")? {
        let raw: String = row.get(0).map_err(|_| "storage")?;
        cases.push(Case {
            event: serde_json::from_str(&raw).map_err(|_| "storage")?,
            revision: row.get(1).map_err(|_| "storage")?,
            title: row.get(2).map_err(|_| "storage")?,
            solution: row.get(3).map_err(|_| "storage")?,
        });
    }
    Ok(cases)
}

fn apply(
    conn: &mut Connection,
    scope: &[u8],
    site: bool,
    operation: Operation,
) -> ResultOf<Vec<Case>> {
    conn.execute_batch(SCHEMA).map_err(|_| "storage")?;
    let tx = conn.transaction().map_err(|_| "storage")?;
    let affected=match operation {
        Operation::List => return list(&tx,scope),
        Operation::Create{event,title,solution}=>{
            validate(&title,&solution)?;
            let journal=load(&tx,scope)?;
            let review=incident::review(&journal,&event,Ok(vec![]),site)?;
            let anchor=serde_json::to_string(review.anchor()).map_err(|_|"storage")?;
            let count:usize=tx.query_row("SELECT count(*) FROM ops_cases WHERE scope=?1",[scope],|row|row.get(0)).map_err(|_|"storage")?;
            if count>=CAP {return Err("full");}
            tx.execute("INSERT INTO ops_cases(scope,anchor,revision,title,solution) VALUES(?1,?2,?3,?4,?5)
                ON CONFLICT(scope,anchor) DO NOTHING",
                params![scope,anchor,Uuid::new_v4().to_string(),title.trim(),solution.trim()])
        }
        // Rotating the revision makes stale edits, deletes and references fail
        // even if another window has since rewritten the same case.
        Operation::Edit{revision,title,solution}=>{
            validate(&title,&solution)?;
            tx.execute("UPDATE ops_cases SET title=?3,solution=?4,revision=?5 WHERE scope=?1 AND revision=?2",
                params![scope,revision,title.trim(),solution.trim(),Uuid::new_v4().to_string()])
        }
        Operation::Delete{revision}=>tx.execute("DELETE FROM ops_cases WHERE scope=?1 AND revision=?2",params![scope,revision]),
    }.map_err(|_|"storage")?;
    if affected != 1 {
        return Err("caseChanged");
    }
    let cases = list(&tx, scope)?;
    tx.commit().map_err(|_| "storage")?;
    Ok(cases)
}

// Resolve a single explicitly selected revision for preview. Do not accept
// model context from the webview or expose the title or absolute timestamp.
pub(super) fn reference(
    conn: &Connection,
    scope: &[u8],
    current: &Event,
    revision: &str,
) -> ResultOf<String> {
    conn.execute_batch(SCHEMA).map_err(|_| "storage")?;
    let (raw, solution): (String, String) = conn
        .query_row(
            "SELECT anchor,solution FROM ops_cases WHERE scope=?1 AND revision=?2",
            params![scope, revision],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| "storage")?
        .ok_or("caseChanged")?;
    let event: Event = serde_json::from_str(&raw).map_err(|_| "storage")?;
    if event.at <= 0 || event.at >= current.at || event.key != current.key {
        return Err("caseChanged");
    }
    check_text(&solution, 1200)?;
    Ok(solution)
}

#[tauri::command]
pub async fn ai_knowledge(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
    operation: Operation,
) -> ResultOf<Vec<Case>> {
    let s = current(&ssh_mgr, &session_id).await?;
    let scope = history::scope(&s, &domain)?;
    let cases = {
        let mut conn = db.lock().map_err(|_| "storage")?;
        apply(&mut conn, &scope, !domain.is_empty(), operation)?
    };
    verify(&ssh_mgr, &session_id, &s).await?;
    Ok(cases)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::alerts::{Change, Journal, SCHEMA as ALERTS};

    fn event(at: i64) -> Event {
        Event {
            at,
            key: "cpu".into(),
            value: 95,
            limit: 90,
            kind: Change::Fired,
        }
    }
    fn setup() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(ALERTS).unwrap();
        let j = Journal {
            events: vec![
                Event {
                    kind: Change::Recovered,
                    value: 12,
                    ..event(20)
                },
                event(10),
            ],
            ..Default::default()
        };
        db.execute(
            "INSERT INTO inspection_alerts(scope,state) VALUES(?1,?2)",
            params![b"a".as_slice(), serde_json::to_string(&j).unwrap()],
        )
        .unwrap();
        db
    }
    fn create(event: Event) -> Operation {
        Operation::Create {
            event,
            title: "CPU".into(),
            solution: "  Check scheduled jobs  ".into(),
        }
    }
    #[test]
    fn canonical_trigger_rejects_forgery_duplicates_and_cross_scope_access() {
        let mut db = setup();
        let close = Event {
            kind: Change::Recovered,
            value: 12,
            ..event(20)
        };
        let cases = apply(&mut db, b"a", false, create(close)).unwrap();
        assert!(cases[0].event == event(10));
        assert_eq!(
            apply(&mut db, b"a", false, create(event(10))).err(),
            Some("caseChanged")
        );
        assert_eq!(
            apply(&mut db, b"a", false, create(event(11))).err(),
            Some("expired")
        );
        assert!(apply(&mut db, b"b", false, Operation::List)
            .unwrap()
            .is_empty());
        let revision = cases[0].revision.clone();
        assert!(apply(
            &mut db,
            b"b",
            false,
            Operation::Delete {
                revision: revision.clone()
            }
        )
        .is_err());
        assert_eq!(
            reference(&db, b"a", &event(30), &revision).unwrap(),
            "Check scheduled jobs"
        );
        for other in [
            event(10),
            event(8),
            Event {
                key: "memory".into(),
                ..event(40)
            },
        ] {
            assert!(reference(&db, b"a", &other, &revision).is_err());
        }
        assert!(reference(&db, b"b", &event(40), &revision).is_err());
    }
    #[test]
    fn editing_invalidates_old_revisions_and_survives_journal_eviction() {
        let mut db = setup();
        let rev = apply(&mut db, b"a", false, create(event(10))).unwrap()[0]
            .revision
            .clone();
        db.execute("DELETE FROM inspection_alerts", []).unwrap();
        let edit = || Operation::Edit {
            revision: rev.clone(),
            title: "updated".into(),
            solution: "Check load".into(),
        };
        let updated = apply(&mut db, b"a", false, edit()).unwrap();
        assert!(apply(&mut db, b"a", false, edit()).is_err());
        assert!(reference(&db, b"a", &event(50), &rev).is_err());
        assert_eq!(updated[0].solution, "Check load");
        assert!(apply(&mut db, b"a", false, Operation::Delete { revision: rev }).is_err());
        let delete = Operation::Delete {
            revision: updated[0].revision.clone(),
        };
        assert!(apply(&mut db, b"a", false, delete).unwrap().is_empty());
    }
    #[test]
    fn rejects_blank_oversized_and_sensitive_notes_at_storage_and_preview() {
        for bad in [" ", "password=example", "192.0.2.1", "sk-testkey", "\u{0}"] {
            assert!(validate("title", bad).is_err());
        }
        assert!(validate(&"名".repeat(81), "ok").is_err());
        assert!(validate("ok", &"文".repeat(1201)).is_err());
        let mut db = setup();
        let rev = apply(&mut db, b"a", false, create(event(10))).unwrap()[0]
            .revision
            .clone();
        db.execute("UPDATE ops_cases SET solution='password=example'", [])
            .unwrap();
        assert_eq!(reference(&db, b"a", &event(30), &rev), Err("sensitive"));
    }
}
