use super::{analysis::supported, load, Journal, Limits};
use crate::{
    ai::{
        current, history, read_sample,
        resources::{self, Resources},
        verify, ResultOf, Sessions,
    },
    DbPool,
};
use serde::Serialize;
use tauri::State;
use tokio::sync::Semaphore;

pub mod risk;

// Bound SSH work even if an overview is closed and immediately reopened.
static SAMPLES: Semaphore = Semaphore::const_new(3);

#[derive(Serialize)]
struct HostAlerts {
    captured: Option<i64>,
    incomplete: bool,
    keys: Vec<String>,
}

#[derive(Serialize)]
pub struct Overview {
    snapshot_id: Option<String>,
    captured: Option<i64>,
    resources: Option<Resources>,
    alerts: Option<HostAlerts>,
    limits: Limits,
}

fn summarize(sample: Option<(i64, Resources)>, journal: Option<Journal>) -> Overview {
    let limits = journal
        .as_ref()
        .map(|j| j.limits.clone())
        .unwrap_or_default();
    let alerts = journal.map(|j| HostAlerts {
        captured: j.captured,
        incomplete: j.incomplete,
        keys: j
            .active
            .into_keys()
            .filter(|k| supported(k) && !matches!(k.as_str(), "days" | "http502"))
            .collect(),
    });
    let (captured, resources) = sample
        .map(|(at, mut r)| {
            // Keep the load-per-core check, replacing the inspection's fixed 90%
            // reminders with the host's saved alert thresholds for percentages.
            r.alerts.retain(|key| *key == "load");
            for (name, reading, limit) in [
                ("cpu", r.cpu_pct, limits.cpu),
                ("memory", r.memory_pct, limits.memory),
                ("root", r.root_pct, limits.root),
                ("inode", r.inode_pct, limits.inode),
                ("swap", r.swap_pct, limits.swap),
            ] {
                if reading.is_some_and(|v| v >= limit) {
                    r.alerts.push(name);
                }
            }
            (Some(at), Some(r))
        })
        .unwrap_or_default();
    Overview {
        snapshot_id: None,
        captured,
        resources,
        alerts,
        limits,
    }
}

// One fixed read-only sample from an already open session. Never create a
// connection, mutate the alert journal, save history or take the AI approval slot.
#[tauri::command]
pub async fn ai_server_overview(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    cache_for_comparison: Option<bool>,
) -> ResultOf<Overview> {
    let s = current(&ssh_mgr, &session_id).await?;
    let _permit = SAMPLES.acquire().await.map_err(|_| "failed")?;
    verify(&ssh_mgr, &session_id, &s).await?;
    let script = include_str!("../resources.sh").replace('\r', "");
    let sample = read_sample(&s, &script)
        .await
        .ok()
        .and_then(|raw| resources::parse(&raw));
    let journal = history::scope(&s, "").ok().and_then(|scope| {
        let conn = db.lock().ok()?;
        load(&conn, &scope).ok()
    });
    verify(&ssh_mgr, &session_id, &s).await?;
    let mut overview = summarize(sample, journal);
    // An in-flight workbench read must not replace a selective fleet preview.
    if cache_for_comparison.unwrap_or(true) {
        let sample = risk::project(&overview);
        overview.snapshot_id = sample.as_ref().map(|s| s.id.clone());
        *s.fleet_sample.lock().map_err(|_| "failed")? = sample;
    }
    Ok(overview)
}

#[cfg(test)]
mod tests {
    use super::super::{Change, Event};
    use super::*;

    #[test]
    fn thresholds_are_host_specific_and_never_write_events() {
        let mut j = Journal::default();
        j.limits.cpu = 75;
        j.limits.root = 98;
        let (at, mut r) = resources::parse("epoch 100\nroot 95%\nload 3 2 1\ncores 2\n").unwrap();
        r.cpu_pct = Some(75);
        let result = summarize(Some((at, r)), Some(j));
        assert_eq!(result.resources.unwrap().alerts, ["load", "cpu"]);
        let saved = result.alerts.unwrap();
        assert!(saved.keys.is_empty() && saved.captured.is_none());
    }

    #[test]
    fn ssh_sample_failure_preserves_host_alerts_without_raw_journal() {
        let mut j = Journal {
            captured: Some(32),
            incomplete: true,
            ..Default::default()
        };
        for key in [
            "service/nginx",
            "memory",
            "days",
            "http502",
            "private.example",
        ] {
            j.active.insert(
                key.into(),
                Event {
                    key: key.into(),
                    at: 31,
                    kind: Change::Fired,
                    value: 95,
                    limit: 90,
                },
            );
        }
        let result = summarize(None, Some(j));
        assert!(result.resources.is_none() && result.captured.is_none());
        let saved = result.alerts.unwrap();
        assert_eq!(saved.keys, ["memory", "service/nginx"]);
        assert!(saved.incomplete);
        assert_eq!(saved.captured, Some(32));
    }

    #[test]
    fn unavailable_storage_is_distinct_from_zero_alerts() {
        let result = summarize(resources::parse("epoch 100\nroot 90%\n"), None);
        assert_eq!(result.resources.unwrap().alerts, ["root"]);
        assert!(result.alerts.is_none());
    }
}
