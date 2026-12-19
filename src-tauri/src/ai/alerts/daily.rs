use super::{
    analysis::{finish, reading, supported, Analysis},
    load, Change, Event, Journal,
};
use crate::{
    ai::{
        current,
        history::{self, Entry},
        provider::{self, Provider, Request},
        verify, ResultOf, Sessions,
    },
    DbPool,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

const INSTRUCTION: &str = r#"Summarize a local calendar day of retained Linux operations data in the requested language. E1 contains sparse resource utilization percentages (first, last, peak, count) and numbers of saved inspections requiring review by category. E2 counts observed alert transitions per metric. Adjusted means a threshold change, not a recovery. E3 lists alerts still open as inferred from retained events at the cutoff, possibly carried over from earlier days. Data may be incomplete. Never infer uninterrupted conditions, incident durations, complete coverage, causality or present health. State the most important observation, limitations and one manual read-only check. Cite only available evidence. No commands, links, markup or requests for secrets. Return only plain prose in JSON: {"hypothesis":"...","missing":"...","check":"...","sources":["E1"]}."#;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Period {
    Week,
    Month,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Calendar {
    period: Period,
    midnights: Vec<i64>,
}

// The webview supplies local calendar boundaries. Do not divide elapsed
// seconds by 86400: DST transitions would shift samples into the wrong day.
fn validate_window(start: i64, end: i64, calendar: Option<&Calendar>) -> ResultOf<()> {
    let day = |a: i64, b: i64| (22 * 3600..=26 * 3600).contains(&b.saturating_sub(a));
    if start < 0 || end > 4_102_444_800 || start >= end {
        return Err("invalid");
    }
    let valid = match calendar {
        None => day(start, end),
        Some(c) => {
            let max = match c.period {
                Period::Week => 7,
                Period::Month => 31,
            };
            (2..=max + 1).contains(&c.midnights.len())
                && c.midnights.first() == Some(&start)
                && c.midnights.last() == Some(&end)
                && c.midnights.windows(2).all(|w| day(w[0], w[1]))
        }
    };
    valid.then_some(()).ok_or("invalid")
}

#[derive(Default, Serialize)]
struct DayStats {
    inspections: usize,
    check: bool,
    peaks: BTreeMap<&'static str, i64>,
    transitions: Counts,
}

#[derive(Serialize)]
struct Metric {
    first: i64,
    last: i64,
    peak: i64,
    count: usize,
}

#[derive(Default, Serialize)]
struct Counts {
    fired: usize,
    recovered: usize,
    adjusted: usize,
}

#[derive(Default, Serialize)]
pub struct Daily {
    period: Option<Period>,
    days: Vec<DayStats>,
    inspections: usize,
    latest_check: Option<i64>,
    metrics: BTreeMap<&'static str, Metric>,
    findings: BTreeMap<&'static str, usize>,
    changes: BTreeMap<String, Counts>,
    pending: Vec<Event>,
    history_unavailable: bool,
}

fn summarize(
    entries: ResultOf<Vec<Entry>>,
    journal: &Journal,
    start: i64,
    end: i64,
    calendar: Option<&Calendar>,
) -> Daily {
    let day = start..end;
    let mut out = Daily {
        period: calendar.map(|c| c.period),
        history_unavailable: entries.is_err(),
        latest_check: journal.captured.filter(|at| day.contains(at)),
        ..Default::default()
    };
    let index = |at: i64| calendar.map(|c| c.midnights.partition_point(|&t| t <= at) - 1);
    if let Some(c) = calendar {
        out.days
            .resize_with(c.midnights.len() - 1, DayStats::default);
    }
    if let Some(i) = out.latest_check.and_then(index) {
        out.days[i].check = true;
    }
    let mut rows = entries.unwrap_or_default();
    rows.retain(|row| day.contains(&row.captured));
    // list() is newest insertion first. Equal timestamps retain save order.
    rows.reverse();
    rows.sort_by_key(|row| row.captured);
    out.inspections = rows.len();
    for row in &rows {
        if let Some(i) = index(row.captured) {
            out.days[i].inspections += 1;
        }
    }
    for key in ["resources", "services", "site", "certificate"] {
        let count = rows
            .iter()
            .filter(|row| row.evidence[key]["state"] == "attention")
            .count();
        if count > 0 {
            out.findings.insert(key, count);
        }
    }
    for key in ["cpu", "memory", "root", "inode", "swap"] {
        let mut values: Vec<_> = rows
            .iter()
            .filter_map(|row| Some((row.captured, reading(&row.evidence, key)?)))
            .collect();
        if let Some(at) = out.latest_check {
            if let Some(&v) = journal.readings.get(key) {
                if (0..=100).contains(&v) && !values.iter().any(|(t, _)| *t == at) {
                    values.push((at, v));
                    values.sort_by_key(|p| p.0);
                }
            }
        }
        for &(at, value) in &values {
            if let Some(i) = index(at) {
                out.days[i]
                    .peaks
                    .entry(key)
                    .and_modify(|v| *v = (*v).max(value))
                    .or_insert(value);
            }
        }
        if let (Some(first), Some(last)) = (values.first(), values.last()) {
            out.metrics.insert(
                key,
                Metric {
                    first: first.1,
                    last: last.1,
                    peak: values.iter().map(|p| p.1).max().unwrap_or_default(),
                    count: values.len(),
                },
            );
        }
    }
    // Reconstruct status at the cutoff. A recovery tomorrow cannot close
    // yesterday's alert. The active map may retain triggers evicted from the log.
    let mut last = BTreeMap::new();
    for event in journal.events.iter().rev().chain(journal.active.values()) {
        if event.at <= 0 || event.at >= end || !supported(&event.key) {
            continue;
        }
        let prior = last.entry(&event.key).or_insert(event);
        if prior.at <= event.at {
            *prior = event;
        }
    }
    out.pending = last
        .into_values()
        .filter(|e| e.kind == Change::Fired)
        .cloned()
        .collect();
    out.pending.sort_by_key(|e| e.at);
    // A trigger can survive in active after its transition was evicted.
    // Include that known firing once, without counting a carried alert anew.
    let evicted = journal
        .active
        .values()
        .filter(|e| e.kind == Change::Fired && !journal.events.contains(e));
    for e in journal
        .events
        .iter()
        .chain(evicted)
        .filter(|e| day.contains(&e.at) && supported(&e.key))
    {
        let add = |counts: &mut Counts| match e.kind {
            Change::Fired => counts.fired += 1,
            Change::Recovered => counts.recovered += 1,
            Change::Adjusted => counts.adjusted += 1,
        };
        add(out.changes.entry(e.key.clone()).or_default());
        if let Some(i) = index(e.at) {
            add(&mut out.days[i].transitions);
        }
    }
    out
}

fn request(report: &Daily, provider: Provider, lang: &str) -> Option<Request> {
    let available = [
        !report.metrics.is_empty() || !report.findings.is_empty(),
        !report.changes.is_empty(),
        !report.pending.is_empty(),
    ];
    if !available.contains(&true) {
        return None;
    }
    let mut summary = json!({
        "E1":{"metrics":report.metrics,"inspection_count":report.inspections,"review_counts":report.findings},
        "E2":report.changes,
        "E3":report.pending.iter().map(|e| &e.key).collect::<Vec<_>>(),
    });
    let mut instruction = INSTRUCTION.to_owned();
    if let Some(period) = report.period {
        instruction = instruction.replace("a local calendar day", "a local calendar week or month");
        instruction.push_str(" The period may still be in progress. Daily arrays run in calendar order. Missing peaks mean no valid reading. Counts reflect retained records only. Identify repeated firings (two or more for the same metric), distinguish them from ongoing alerts, and suggest targeted operational improvements with read-only verification. Do not extrapolate rates or assume unobserved days were healthy.");
        summary["period"] = json!(period);
        summary["days_included"] = json!(report.days.len());
        summary["history_unavailable"] = json!(report.history_unavailable);
        summary["E1"]["daily_peaks"] =
            json!(report.days.iter().map(|d| &d.peaks).collect::<Vec<_>>());
        summary["E2"] = json!({
            "by_metric": report.changes,
            "daily_transitions": report.days.iter().map(|d| &d.transitions).collect::<Vec<_>>()
        });
    }
    Some(provider::build(
        provider,
        summary,
        lang,
        &instruction,
        available,
        false,
    ))
}

#[tauri::command]
pub async fn ai_daily_report(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
    start: i64,
    end: i64,
    calendar: Option<Calendar>,
    language: String,
    provider: Option<Provider>,
) -> ResultOf<Analysis<Daily>> {
    validate_window(start, end, calendar.as_ref())?;
    let s = current(&ssh_mgr, &session_id).await?;
    let scope = history::scope(&s, &domain)?;
    let report = {
        let conn = db.lock().map_err(|_| "storage")?;
        let journal = load(&conn, &scope)?;
        summarize(
            history::list(&conn, &scope),
            &journal,
            start,
            end,
            calendar.as_ref(),
        )
    };
    verify(&ssh_mgr, &session_id, &s).await?;
    let payload = provider.and_then(|p| request(&report, p, &language));
    finish(&s, report, payload)
}

// The native dialog owns the destination. The webview cannot supply a path.
#[tauri::command]
pub async fn ai_daily_export(
    app: tauri::AppHandle,
    date: String,
    period: Option<Period>,
    content: String,
) -> ResultOf<bool> {
    if date.len() != 10
        || chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").is_err()
        || content.trim().is_empty()
        || content.len() > 128 * 1024
        || content.contains('\0')
    {
        return Err("invalid");
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let prefix = match period {
        Some(Period::Week) => "LeePanel-week",
        Some(Period::Month) => "LeePanel-month",
        None => "LeePanel",
    };
    app.dialog()
        .file()
        .add_filter("Text", &["txt"])
        .set_file_name(format!("{prefix}-{date}.txt"))
        .save_file(move |chosen| {
            let _ = tx.send(chosen);
        });
    let Some(chosen) = rx.await.map_err(|_| "storage")? else {
        return Ok(false);
    };
    let path = chosen.into_path().map_err(|_| "storage")?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
    {
        return Err("invalid");
    }
    tokio::task::spawn_blocking(move || std::fs::write(path, content))
        .await
        .map_err(|_| "storage")?
        .map_err(|_| "storage")?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(at: i64, cpu: i64) -> Entry {
        Entry {
            captured: at,
            evidence: json!({"resources":{"state":"attention","data":{"cpu_pct":cpu,"raw":"secret.example"}}}),
        }
    }
    fn event(at: i64, kind: Change) -> Event {
        Event {
            at,
            kind,
            key: "cpu".into(),
            value: 95,
            limit: 90,
        }
    }

    #[test]
    fn resources_are_chronological_and_missing_is_not_zero() {
        let mut journal = Journal {
            captured: Some(19),
            ..Default::default()
        };
        journal.readings.insert("cpu".into(), 0);
        let r = summarize(
            Ok(vec![
                row(20, 99),
                row(10, 25),
                row(14, 103),
                row(12, 75),
                row(9, 90),
            ]),
            &journal,
            10,
            20,
            None,
        );
        assert_eq!(r.inspections, 3);
        let metric = &r.metrics["cpu"];
        assert_eq!(
            (metric.first, metric.peak, metric.last, metric.count),
            (25, 75, 0, 3)
        );
        assert_eq!(r.metrics.len(), 1);
        let req = request(&r, Provider::DeepSeek, "en").unwrap();
        assert_eq!(req.available, [true, false, false]);
        assert!(!req.body.contains("secret.example"));
    }

    #[test]
    fn counts_only_in_day_and_carries_open_alerts() {
        let mut journal = Journal {
            events: vec![
                event(20, Change::Recovered),
                event(10, Change::Fired),
                event(8, Change::Recovered),
            ],
            ..Default::default()
        };
        let r = summarize(Ok(vec![]), &journal, 10, 20, None);
        assert_eq!(r.changes["cpu"].fired, 1);
        assert_eq!(r.changes["cpu"].recovered, 0);
        assert_eq!(r.pending.len(), 1);
        journal.events.insert(1, event(19, Change::Adjusted));
        let r = summarize(Ok(vec![]), &journal, 11, 20, None);
        assert_eq!(r.changes["cpu"].adjusted, 1);
        assert!(r.pending.is_empty());
        journal.active.insert(
            "memory".into(),
            Event {
                key: "memory".into(),
                ..event(2, Change::Fired)
            },
        );
        let r = summarize(Err("storage"), &journal, 21, 30, None);
        assert!(r.history_unavailable);
        assert_eq!(r.pending.len(), 1);
        assert!(r.changes.is_empty());
        assert_eq!(
            request(&r, Provider::Qwen, "en").unwrap().available,
            [false, false, true]
        );
    }

    #[test]
    fn absent_data_cannot_trigger_an_ai_request() {
        let r = summarize(Ok(vec![]), &Journal::default(), 1, 86401, None);
        assert!(request(&r, Provider::Qwen, "en").is_none());
    }

    #[test]
    fn accepts_partial_and_dst_periods_but_rejects_invalid_boundaries() {
        let mut c = Calendar {
            period: Period::Week,
            midnights: vec![0, 23 * 3600, 48 * 3600],
        };
        assert!(validate_window(0, 48 * 3600, Some(&c)).is_ok());
        assert!(validate_window(0, 48 * 3600, None).is_err());
        assert!(validate_window(1, 48 * 3600, Some(&c)).is_err());
        for days in [
            vec![],
            vec![0],
            vec![0, 0, 86400],
            vec![0, 3600, 86400],
            vec![0, i64::MAX, 86400],
        ] {
            c.midnights = days;
            assert!(validate_window(0, 86400, Some(&c)).is_err());
        }
        c.midnights = (0..=31).map(|d| d * 86400).collect();
        assert!(validate_window(0, 31 * 86400, Some(&c)).is_err());
        c.period = Period::Month;
        assert!(validate_window(0, 31 * 86400, Some(&c)).is_ok());
        c.midnights.push(32 * 86400);
        assert!(validate_window(0, 32 * 86400, Some(&c)).is_err());
    }

    #[test]
    fn daily_peaks_and_repeats_use_local_boundaries_and_exclude_future_events() {
        let a = 1_700_000_000;
        let b = a + 23 * 3600;
        let c = b + 86400;
        let end = c + 86400;
        let calendar = Calendar {
            period: Period::Week,
            midnights: vec![a, b, c, end],
        };
        let mut j = Journal {
            captured: Some(c),
            events: vec![
                event(end, Change::Recovered),
                event(c, Change::Fired),
                event(b, Change::Adjusted),
                event(a, Change::Fired),
                event(a - 1, Change::Recovered),
            ],
            ..Default::default()
        };
        j.readings.insert("cpu".into(), 100);
        let r = summarize(
            Ok(vec![row(end, 98), row(c, 0), row(b - 1, 92), row(a, 34)]),
            &j,
            a,
            end,
            Some(&calendar),
        );
        assert_eq!(r.inspections, 3);
        assert_eq!(r.days[0].peaks["cpu"], 92);
        assert!(r.days[1].peaks.is_empty());
        assert_eq!(r.days[2].peaks["cpu"], 0);
        assert!(r.days[2].check);
        assert_eq!(r.days[1].transitions.adjusted, 1);
        assert_eq!(r.changes["cpu"].fired, 2);
        assert_eq!(r.changes["cpu"].recovered, 0);
        assert_eq!(r.pending.len(), 1);
        let payload = request(&r, Provider::Qwen, "zh-CN").unwrap();
        assert_eq!(payload.available, [true, true, true]);
        assert!(payload.body.contains("daily_peaks") && payload.body.contains("daily_transitions"));
        assert!(!payload.body.contains("secret.example") && !payload.body.contains("1700000000"));
    }

    #[test]
    fn active_triggers_are_counted_once_only_in_their_original_period() {
        let mut j = Journal::default();
        let e = event(10, Change::Fired);
        j.active.insert("cpu".into(), e.clone());
        for events in [vec![], vec![e]] {
            j.events = events;
            let current = summarize(Err("storage"), &j, 1, 20, None);
            assert_eq!(current.changes["cpu"].fired, 1);
            let next = summarize(Ok(vec![]), &j, 20, 30, None);
            assert!(next.changes.is_empty());
            assert_eq!(next.pending.len(), 1);
        }
    }
}
