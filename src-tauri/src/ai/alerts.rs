use super::{
    current, history,
    inspection::{snapshot, Inspection},
    verify, ResultOf, Sessions,
};
use crate::DbPool;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::State;

pub mod analysis;
pub mod daily;
pub mod incident;
pub mod knowledge;
pub mod overview;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS inspection_alerts (
    scope BLOB PRIMARY KEY, state TEXT NOT NULL
)";
const MAX_EVENTS: usize = 100;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    cpu: u32,
    memory: u32,
    root: u32,
    inode: u32,
    swap: u32,
    http502: u32,
    days: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            cpu: 90,
            memory: 90,
            root: 90,
            inode: 90,
            swap: 90,
            http502: 1,
            days: 30,
        }
    }
}

impl Limits {
    fn validate(&self) -> ResultOf<()> {
        if [self.cpu, self.memory, self.root, self.inode, self.swap]
            .iter()
            .all(|n| (1..=100).contains(n))
            && (1..=200).contains(&self.http502)
            && (1..=365).contains(&self.days)
        {
            Ok(())
        } else {
            Err("invalid")
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Change {
    Fired,
    Recovered,
    Adjusted,
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    key: String,
    at: i64,
    kind: Change,
    value: i64,
    limit: u32,
}

#[derive(Default, Deserialize, Serialize)]
pub struct Journal {
    limits: Limits,
    captured: Option<i64>,
    active: BTreeMap<String, Event>,
    // Active events identify the original firing for reviews and saved cases.
    // Track the last confirmed breach separately, even across missing samples.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    breached_limits: BTreeMap<String, u32>,
    events: Vec<Event>,
    readings: BTreeMap<String, i64>,
    incomplete: bool,
}

#[derive(Serialize)]
pub struct Outcome {
    state: Journal,
    changes: usize,
}

impl Journal {
    fn observe(&mut self, key: &str, value: Option<i64>, limit: u32) {
        let Some(value) = value else {
            self.incomplete = true;
            return;
        };
        self.readings.insert(key.to_owned(), value);
        let exceeds = |threshold: u32| {
            if key == "days" {
                value <= threshold as i64
            } else {
                value >= threshold as i64
            }
        };
        let bad = exceeds(limit);
        let kind = if bad {
            self.breached_limits.insert(key.into(), limit);
            if self.active.contains_key(key) {
                return;
            }
            Change::Fired
        } else if let Some(old) = self.active.remove(key) {
            let previous = self.breached_limits.remove(key).unwrap_or(old.limit);
            if exceeds(previous) {
                Change::Adjusted
            } else {
                Change::Recovered
            }
        } else {
            return;
        };
        let event = Event {
            key: key.to_owned(),
            at: self.captured.unwrap_or_default(),
            kind,
            value,
            limit,
        };
        if bad {
            self.active.insert(key.to_owned(), event.clone());
        }
        self.events.insert(0, event);
    }

    fn apply(&mut self, at: i64, limits: Limits, report: &Inspection, with_site: bool) -> usize {
        let before = self.events.len();
        // Older journals only stored the original firing and the last check.
        // A missing reading cannot establish that a new threshold was crossed.
        if self.breached_limits.is_empty() && !self.active.is_empty() {
            for (key, limit) in [
                ("cpu", self.limits.cpu),
                ("memory", self.limits.memory),
                ("root", self.limits.root),
                ("inode", self.limits.inode),
                ("swap", self.limits.swap),
                ("http502", self.limits.http502),
                ("days", self.limits.days),
            ] {
                if self.active.contains_key(key) && self.readings.contains_key(key) {
                    self.breached_limits.insert(key.into(), limit);
                }
            }
        }
        self.captured = Some(at);
        self.incomplete = false;
        self.readings.clear();
        let host = report.resources.data.as_ref();
        for (name, value, limit) in [
            ("cpu", host.and_then(|r| r.cpu_pct), limits.cpu),
            ("memory", host.and_then(|r| r.memory_pct), limits.memory),
            ("root", host.and_then(|r| r.root_pct), limits.root),
            ("inode", host.and_then(|r| r.inode_pct), limits.inode),
            ("swap", host.and_then(|r| r.swap_pct), limits.swap),
        ] {
            if name == "swap" && host.is_some_and(|r| r.swap_disabled) {
                continue;
            }
            self.observe(name, value.map(i64::from), limit);
        }
        // An inactive or absent unit is not proof that a failed service recovered.
        if let Some(units) = &report.services.data {
            for (name, status) in units {
                let reading = match *status {
                    "failed" => Some(1),
                    "active" => Some(0),
                    "inactive" => continue,
                    _ => None,
                };
                self.observe(&format!("service/{name}"), reading, 1);
            }
        } else {
            self.incomplete = true;
        }
        if with_site {
            let count = report.site.data.as_ref().and_then(|e| {
                let full = e.access.state == "ok"
                    && e.access.recent > 0
                    && !e.access.truncated
                    && e.access.unknown == 0;
                self.incomplete |= !full;
                // A partial sample can prove the threshold was reached, never recovery.
                (full || e.http_502 >= limits.http502).then_some(i64::from(e.http_502))
            });
            self.observe("http502", count, limits.http502);
            let days = report
                .certificate
                .data
                .as_ref()
                .filter(|c| matches!(c.validity, "valid" | "soon" | "expired"))
                .and_then(|c| c.days_left);
            self.observe("days", days, limits.days);
        }
        self.incomplete |= self
            .active
            .keys()
            .any(|key| !self.readings.contains_key(key));
        self.limits = limits;
        let changes = self.events.len() - before;
        self.events.truncate(MAX_EVENTS);
        changes
    }
}

fn load(db: &Connection, scope: &[u8]) -> ResultOf<Journal> {
    db.execute_batch(SCHEMA).map_err(|_| "storage")?;
    let row: Option<String> = db
        .query_row(
            "SELECT state FROM inspection_alerts WHERE scope=?1",
            [scope],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "storage")?;
    match row {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| "storage"),
        None => Ok(Journal::default()),
    }
}

fn record(
    db: &mut Connection,
    scope: &[u8],
    captured: i64,
    limits: Limits,
    report: &Inspection,
    site: bool,
) -> ResultOf<Outcome> {
    let tx = db.transaction().map_err(|_| "storage")?;
    let mut state = load(&tx, scope)?;
    let changes = state.apply(captured, limits, report, site);
    let raw = serde_json::to_string(&state).map_err(|_| "storage")?;
    tx.execute(
        "INSERT OR REPLACE INTO inspection_alerts(scope,state) VALUES (?1,?2)",
        rusqlite::params![scope, raw],
    )
    .map_err(|_| "storage")?;
    tx.commit().map_err(|_| "storage")?;
    Ok(Outcome { state, changes })
}

#[tauri::command]
pub async fn ai_alert_state(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
) -> ResultOf<Journal> {
    let s = current(&ssh_mgr, &session_id).await?;
    let key = history::scope(&s, &domain)?;
    let state = {
        let conn = db.lock().map_err(|_| "storage")?;
        load(&conn, &key)?
    };
    verify(&ssh_mgr, &session_id, &s).await?;
    Ok(state)
}

#[tauri::command]
pub async fn ai_alert_check(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
    limits: Limits,
) -> ResultOf<Outcome> {
    limits.validate()?;
    let s = current(&ssh_mgr, &session_id).await?;
    let key = history::scope(&s, &domain)?;
    let _guard = s.alert_check.try_lock().map_err(|_| "busy")?;
    let (captured, report) = snapshot(&s, &domain).await?;
    verify(&ssh_mgr, &session_id, &s).await?;
    let mut conn = db.lock().map_err(|_| "storage")?;
    record(
        &mut conn,
        &key,
        captured,
        limits,
        &report,
        !domain.is_empty(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{evidence::Evidence, resources};

    fn sample(cpu: u32) -> Inspection {
        let (_, mut host) = resources::parse("epoch 10\n").unwrap();
        host.cpu_pct = Some(cpu);
        Inspection::new(Some(host), None, false, None, None)
    }

    #[test]
    fn threshold_validation_and_transitions() {
        let mut state = Journal::default();
        assert!(Limits {
            cpu: 0,
            ..Default::default()
        }
        .validate()
        .is_err());
        assert!(Limits {
            http502: 201,
            ..Default::default()
        }
        .validate()
        .is_err());
        assert_eq!(state.apply(1, Limits::default(), &sample(90), false), 1);
        assert_eq!(state.apply(2, Limits::default(), &sample(99), false), 0);
        assert_eq!(
            state.apply(
                3,
                Limits::default(),
                &Inspection::new(None, None, false, None, None),
                false
            ),
            0
        );
        assert_eq!(state.active["cpu"].at, 1);
        assert_eq!(state.apply(4, Limits::default(), &sample(89), false), 1);
        assert_eq!(state.events[0].kind, Change::Recovered);
        state.apply(5, Limits::default(), &sample(92), false);
        state.apply(
            6,
            Limits {
                cpu: 95,
                ..Default::default()
            },
            &sample(92),
            false,
        );
        assert_eq!(state.events[0].kind, Change::Adjusted);
        state.apply(7, Limits::default(), &sample(98), false);
        state.apply(
            8,
            Limits {
                cpu: 95,
                ..Default::default()
            },
            &sample(50),
            false,
        );
        assert_eq!(state.events[0].kind, Change::Recovered);
    }

    #[test]
    fn ongoing_breaches_use_the_last_observed_rule_without_rewriting_the_event() {
        let mut j = Journal::default();
        j.apply(1, Limits::default(), &sample(91), false);
        let changed = || Limits {
            cpu: 95,
            ..Default::default()
        };
        assert_eq!(j.apply(2, changed(), &sample(99), false), 0);
        assert_eq!(j.active["cpu"].limit, 90);
        assert!(j.active["cpu"] == j.events[0]);
        let mut j: Journal = serde_json::from_str(&serde_json::to_string(&j).unwrap()).unwrap();
        j.apply(3, changed(), &sample(92), false);
        assert_eq!(j.events[0].kind, Change::Recovered);
        assert!(j.breached_limits.is_empty());

        j.observe("days", Some(20), 30);
        j.observe("days", Some(20), 45);
        j.observe("days", None, 15);
        j.observe("days", Some(35), 15);
        assert_eq!(j.events[0].kind, Change::Adjusted);
        assert!(j.breached_limits.is_empty());
    }

    #[test]
    fn old_journals_without_per_metric_limits_still_resolve() {
        let mut j = Journal::default();
        j.apply(1, Limits::default(), &sample(91), false);
        let mut raw = serde_json::to_value(j).unwrap();
        raw.as_object_mut().unwrap().remove("breached_limits");
        let mut j: Journal = serde_json::from_value(raw.clone()).unwrap();
        j.observe("cpu", Some(92), 95);
        assert_eq!(j.events[0].kind, Change::Adjusted);
        raw["limits"]["cpu"] = 95.into();
        raw["readings"]["cpu"] = 99.into();
        let mut upgraded: Journal = serde_json::from_value(raw).unwrap();
        upgraded.apply(2, upgraded.limits.clone(), &sample(92), false);
        assert_eq!(upgraded.events[0].kind, Change::Recovered);
    }

    #[test]
    fn partial_site_sample_can_trigger_but_does_not_prove_full_coverage() {
        let (_, host) = resources::parse("epoch 10\nstart 0 0 0 0 0 0 0 0\nend 1 0 0 5 0 0 0 0\nMemTotal: 10\nMemAvailable: 8\nroot 20%\ninodes 30%\nSwapTotal: 0\n").unwrap();
        let (_, cert) = crate::ai::certificate::parse(
            "epoch 10\nnotBefore 1\nnotAfter 9999999\n",
            "example.org",
        )
        .unwrap();
        let mut site = Evidence::default();
        site.access.state = "ok";
        site.access.recent = 2;
        site.access.truncated = true;
        site.http_502 = 1;
        let mut report = Inspection::new(
            Some(host),
            Some(BTreeMap::from([("nginx".into(), "active")])),
            true,
            Some(site),
            Some(cert),
        );
        let mut j = Journal::default();
        assert_eq!(j.apply(1, Limits::default(), &report, true), 1);
        assert!(j.incomplete && j.active.contains_key("http502"));
        report.site.data.as_mut().unwrap().http_502 = 0;
        assert_eq!(j.apply(2, Limits::default(), &report, true), 0);
        assert!(j.incomplete && j.active.contains_key("http502"));
        report.site.data.as_mut().unwrap().access.truncated = false;
        assert_eq!(j.apply(3, Limits::default(), &report, true), 1);
        assert!(!j.incomplete && j.active.is_empty());
    }

    #[test]
    fn insufficient_traffic_and_missing_units_do_not_resolve() {
        let mut state = Journal::default();
        let run = |count, recent, truncated, service| {
            let mut site = Evidence::default();
            site.access.state = "ok";
            site.access.recent = recent;
            site.access.truncated = truncated;
            site.http_502 = count;
            Inspection::new(
                None,
                Some(BTreeMap::from([("nginx".into(), service)])),
                true,
                Some(site),
                None,
            )
        };
        state.apply(1, Limits::default(), &run(2, 3, true, "failed"), true);
        assert_eq!(state.active.len(), 2);
        state.apply(2, Limits::default(), &run(0, 0, false, "inactive"), true);
        state.apply(3, Limits::default(), &run(0, 4, true, "unknown"), true);
        assert_eq!(state.active.len(), 2);
        state.apply(4, Limits::default(), &run(0, 4, false, "active"), true);
        assert!(state.active.is_empty());
    }

    #[test]
    fn certificate_boundary_and_history_limit() {
        let mut journal = Journal::default();
        journal.observe("days", Some(30), 30);
        assert!(journal.active.contains_key("days"));
        journal.observe("days", None, 30);
        assert!(journal.active.contains_key("days"));
        journal.observe("days", Some(31), 30);
        assert!(journal.active.is_empty());
        for i in 0..110 {
            journal.apply(
                i,
                Limits::default(),
                &sample(if i % 2 == 0 { 95 } else { 2 }),
                false,
            );
        }
        assert_eq!(journal.events.len(), MAX_EVENTS);
        assert_eq!(journal.events[0].at, 109);
    }

    #[test]
    fn journal_survives_reload_and_is_scoped() {
        let mut db = Connection::open_in_memory().unwrap();
        record(&mut db, b"a", 1, Limits::default(), &sample(91), false).unwrap();
        assert!(load(&db, b"b").unwrap().events.is_empty());
        let result = record(&mut db, b"a", 2, Limits::default(), &sample(93), false).unwrap();
        assert_eq!(result.changes, 0);
        assert_eq!(result.state.active["cpu"].at, 1);
        assert_eq!(result.state.readings["cpu"], 93);
    }
}
