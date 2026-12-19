use super::{load, Event, Journal};
use crate::{
    ai::{
        current, history,
        inspection::supported_service,
        provider::{self, Provider, Request},
        verify, ResultOf, Sessions,
    },
    DbPool,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Instant;
use tauri::State;
use uuid::Uuid;

const WINDOW: i64 = 7 * 86400;
const INSTRUCTION: &str = r#"Explain one recorded Linux alert transition in the requested language. E1 is the selected event and threshold. E2 is earlier evidence for the same metric (saved snapshots and separate alert transitions). E3 is the last available check of this scope, not a live probe. Offsets are seconds relative to E1. CPU, memory, root, inode and swap are utilization percentages. HTTP 502 counts are five-minute samples, possibly overlapping. Service values 1 and 0 mean failed and active. Days count down to configured certificate expiry. An adjusted transition is a rule change, not recovery. Do not infer uninterrupted conditions, causation, successful repairs or current health. Offer one plausible explanation, state what is missing and suggest one manual read-only check. No commands, links, markup or secrets. Cite E1 and only other available IDs. Return plain prose in JSON only: {"hypothesis":"...","missing":"...","check":"...","sources":["E1"]}."#;

#[derive(Serialize)]
struct Point {
    at: i64,
    value: i64,
}

#[derive(Serialize)]
pub struct Context {
    event: Event,
    samples: Vec<Point>,
    previous: Vec<Event>,
    latest: Option<Point>,
    history_unavailable: bool,
}

#[derive(Serialize)]
pub struct Analysis<T> {
    context: T,
    pub(in crate::ai) token: Option<String>,
    preview: Option<String>,
    expires_at_ms: Option<u64>,
}

pub(super) fn supported(key: &str) -> bool {
    matches!(
        key,
        "cpu" | "memory" | "root" | "inode" | "swap" | "days" | "http502"
    ) || key.strip_prefix("service/").is_some_and(supported_service)
}

// Never forward stored JSON. Extract one bounded scalar from a recognized schema.
pub(super) fn reading(e: &Value, key: &str) -> Option<i64> {
    match key {
        "cpu" | "memory" | "root" | "inode" | "swap" => e["resources"]["data"]
            [format!("{key}_pct")]
        .as_i64()
        .filter(|v| (0..=100).contains(v)),
        "days" => {
            let c = &e["certificate"]["data"];
            if !matches!(c["validity"].as_str(), Some("expired" | "soon" | "valid")) {
                return None;
            }
            c["days_left"]
                .as_i64()
                .filter(|v| (0..=3_000_000).contains(v))
        }
        "http502" => {
            let data = &e["site"]["data"];
            let access = &data["access"];
            let recent = access["recent"].as_i64()?;
            if access["state"] != "ok"
                || !(1..=200).contains(&recent)
                || access["truncated"] != false
                || access["unknown"] != 0
            {
                return None;
            }
            data["http_502"]
                .as_i64()
                .filter(|v| (0..=recent).contains(v))
        }
        _ => match e["services"]["data"][key.strip_prefix("service/")?].as_str()? {
            "active" => Some(0),
            "failed" => Some(1),
            _ => None,
        },
    }
}

fn context(
    journal: &Journal,
    selected: &Event,
    history: ResultOf<Vec<history::Entry>>,
) -> ResultOf<Context> {
    // Match immutable fields rather than a list index. The scheduler may have
    // prepended events, or evicted an old but still active incident.
    let event = journal
        .events
        .iter()
        .chain(journal.active.values())
        .find(|e| *e == selected && supported(&e.key) && e.at > 0)
        .ok_or("expired")?;
    let before = |at: i64| at >= event.at.saturating_sub(WINDOW) && at < event.at;
    let history_unavailable = history.is_err();
    let mut samples: Vec<_> = history
        .unwrap_or_default()
        .iter()
        .filter(|row| before(row.captured))
        .filter_map(|row| {
            Some(Point {
                at: row.captured,
                value: reading(&row.evidence, &event.key)?,
            })
        })
        .collect();
    samples.sort_by_key(|p| std::cmp::Reverse(p.at));
    samples.truncate(6);
    let mut previous: Vec<_> = journal
        .events
        .iter()
        .filter(|e| e.key == event.key && before(e.at))
        .cloned()
        .collect();
    previous.sort_by_key(|e| std::cmp::Reverse(e.at));
    previous.truncate(6);
    let latest = journal
        .captured
        .filter(|at| *at >= event.at)
        .zip(journal.readings.get(&event.key))
        .map(|(at, value)| Point { at, value: *value });
    Ok(Context {
        event: event.clone(),
        samples,
        previous,
        latest,
        history_unavailable,
    })
}

fn request(ctx: &Context, provider: Provider, language: &str) -> Request {
    let selected = &ctx.event;
    let point = |p: &Point| json!({"offset_seconds":p.at-selected.at, "value":p.value});
    let prior = ctx
        .previous
        .iter()
        .map(|e| {
            json!({
                "offset_seconds":e.at-selected.at,"value":e.value,"limit":e.limit,"kind":e.kind
            })
        })
        .collect::<Vec<_>>();
    let available = [
        true,
        !ctx.samples.is_empty() || !ctx.previous.is_empty(),
        ctx.latest.is_some(),
    ];
    let summary = json!({
        "E1":{"metric":selected.key,"kind":selected.kind,"value":selected.value,"limit":selected.limit},
        "E2":{"snapshots":ctx.samples.iter().map(point).collect::<Vec<_>>(),"transitions":prior},
        "E3":ctx.latest.as_ref().map(point)
    });
    provider::build(provider, summary, language, INSTRUCTION, available, true)
}

#[tauri::command]
pub async fn ai_alert_analysis(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, DbPool>,
    session_id: String,
    domain: String,
    event: Event,
    language: String,
    provider: Option<Provider>,
) -> ResultOf<Analysis<Context>> {
    let s = current(&ssh_mgr, &session_id).await?;
    let scope = history::scope(&s, &domain)?;
    let context = {
        let conn = db.lock().map_err(|_| "storage")?;
        let journal = load(&conn, &scope)?;
        context(&journal, &event, history::list(&conn, &scope))?
    };
    verify(&ssh_mgr, &session_id, &s).await?;
    let payload = provider.map(|p| request(&context, p, &language));
    finish(&s, context, payload)
}

pub(in crate::ai) fn finish<T>(
    s: &crate::ssh::SshSession,
    context: T,
    payload: Option<Request>,
) -> ResultOf<Analysis<T>> {
    finish_before(s, context, payload, None)
}

pub(in crate::ai) fn finish_before<T>(
    s: &crate::ssh::SshSession,
    context: T,
    payload: Option<Request>,
    valid_until: Option<Instant>,
) -> ResultOf<Analysis<T>> {
    let Some(request) = payload else {
        return Ok(Analysis {
            context,
            token: None,
            preview: None,
            expires_at_ms: None,
        });
    };
    let preview = request.body.clone();
    let token = Uuid::new_v4().to_string();
    let mut slot = s.ai.lock().map_err(|_| "failed")?;
    let expires_at_ms = slot.preview(&token, request, valid_until)?;
    slot.schedule_expiration(s);
    Ok(Analysis {
        context,
        token: Some(token),
        preview: Some(preview),
        expires_at_ms: Some(expires_at_ms),
    })
}

#[cfg(test)]
mod tests {
    use super::super::Change;
    use super::*;
    fn event(at: i64) -> Event {
        Event {
            key: "cpu".into(),
            at,
            kind: Change::Fired,
            limit: 90,
            value: 95,
        }
    }
    fn entry(at: i64, pct: Value) -> history::Entry {
        history::Entry {
            captured: at,
            evidence: json!({"resources":{"data":{"cpu_pct":pct,"other":"private.host"}}}),
        }
    }
    fn facts(req: &Request) -> Value {
        let body: Value = serde_json::from_str(&req.body).unwrap();
        serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap()
    }
    #[test]
    fn selected_event_must_belong_to_the_journal() {
        let mut journal = Journal::default();
        assert!(context(&journal, &event(12), Ok(vec![])).is_err());
        journal.active.insert("cpu".into(), event(12));
        let mut fake = event(12);
        fake.limit = 99;
        assert!(context(&journal, &fake, Ok(vec![])).is_err());
        let ctx = context(&journal, &event(12), Err("storage")).unwrap();
        assert!(ctx.history_unavailable);
        let req = request(&ctx, Provider::Qwen, "zh-CN");
        assert_eq!(req.available, [true, false, false]);
        assert!(req.require_first);
        assert_eq!(facts(&req)["E2"], Value::Null);
    }

    #[test]
    fn only_prior_same_metric_samples_and_relative_times_are_sent() {
        let t = 1735689600;
        let mut other = event(t - 3);
        other.key = "memory".into();
        let journal = Journal {
            captured: Some(t + 5),
            events: vec![event(t + 1), event(t), other, event(t - 2)],
            readings: std::collections::BTreeMap::from([("cpu".into(), 77)]),
            ..Default::default()
        };
        let mut rows = vec![
            entry(t + 1, json!(1)),
            entry(t - WINDOW - 1, json!(2)),
            entry(t - 1, json!("private")),
            entry(t, json!(4)),
        ];
        for i in (2..=10).rev() {
            rows.push(entry(t - i, json!(i)));
        }
        let ctx = context(&journal, &event(t), Ok(rows)).unwrap();
        assert_eq!(ctx.samples.len(), 6);
        assert_eq!(ctx.samples[0].value, 2);
        assert_eq!(ctx.previous.len(), 1);
        let req = request(&ctx, Provider::DeepSeek, "en");
        assert_eq!(req.available, [true, true, true]);
        assert_eq!(facts(&req)["E3"]["offset_seconds"], 5);
        assert!(!req.body.contains("private") && !req.body.contains("1735689600"));
    }

    #[test]
    fn gaps_and_incomplete_logs_never_become_healthy_readings() {
        let mut v = json!({"site":{"data":{"access":{"state":"ok","recent":4,"unknown":0,"truncated":true},"http_502":0}},
            "services":{"data":{"nginx":"inactive","php8.3-fpm":"failed"}},
            "certificate":{"data":{"validity":"expired","days_left":0}}});
        assert_eq!(reading(&v, "http502"), None);
        v["site"]["data"]["access"]["truncated"] = json!(false);
        assert_eq!(reading(&v, "http502"), Some(0));
        assert_eq!(reading(&v, "service/nginx"), None);
        assert_eq!(reading(&v, "service/php8.3-fpm"), Some(1));
        assert_eq!(reading(&v, "days"), Some(0));
        assert!(!supported("service/private.host"));
    }
}
