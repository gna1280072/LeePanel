use super::Overview;
use crate::{
    ai::{
        alerts::analysis::{finish_before, Analysis},
        provider::{self, Provider, Request},
        ResultOf, Sessions,
    },
    ssh::SshSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::State;

const PROMPT: &str = r#"Compare Linux hosts in the requested language. Each non-null E1/E2/E3 is a separate host. Identify the highest priority for manual review, compare readings against each host's percentage limits and distinguish shared breaches from isolated ones. Load is 1/5/15 minutes, compare with cores. Previous open alerts are from independent, possibly stale checks, never proof of current failure. Null means unknown. Do not infer trends, shared causes or recovery. If no clear risk, say so. Give a concise ordered plan of read-only checks. Use only host IDs, plain prose, no commands, links, markup or secrets. Cite every supplied host exactly once in sources. JSON only: {"hypothesis":"priority and comparison","missing":"limitations","check":"checks in order","sources":["E1","E2"]}."#;

const SAMPLE_TTL: Duration = Duration::from_secs(300);

// Only the latest typed projection belongs to this SSH connection. The webview
// can refer to it by nonce, but cannot supply or edit the evidence.
#[derive(Clone)]
pub struct Sample {
    pub(super) id: String,
    created: Instant,
    evidence: Value,
}

pub(super) fn project(row: &Overview) -> Option<Sample> {
    let r = row
        .resources
        .as_ref()
        .filter(|r| r.available().contains(&true))?;
    let l = &row.limits;
    let open = row
        .alerts
        .as_ref()
        .filter(|a| a.captured.is_some() || !a.keys.is_empty());
    Some(Sample {
        id: uuid::Uuid::new_v4().to_string(),
        created: Instant::now(),
        evidence: json!({
            "sample": r,
            "limits_pct": {"cpu":l.cpu,"memory":l.memory,"root":l.root,"inode":l.inode,"swap":l.swap},
            "previous_open":open.map(|a| &a.keys),
            "previous_check_incomplete":open.map(|a| a.incomplete),
            "using_default_limits_due_to_read_error":row.alerts.is_none(),
        }),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    session_id: String,
    snapshot_id: String,
}

fn validate(session_id: &str, targets: &[Target]) -> ResultOf<()> {
    if !(2..=3).contains(&targets.len())
        || targets[0].session_id != session_id
        || targets
            .iter()
            .enumerate()
            .any(|(i, t)| targets[..i].iter().any(|p| p.session_id == t.session_id))
    {
        return Err("invalid");
    }
    Ok(())
}

fn lookup<'a>(sample: Option<&'a Sample>, id: &str) -> ResultOf<&'a Sample> {
    sample
        .filter(|s| s.id == id && s.created.elapsed() < SAMPLE_TTL)
        .ok_or("expired")
}

async fn resolve(manager: &Sessions, targets: &[Target]) -> ResultOf<Vec<(SshSession, Sample)>> {
    let mgr = manager.lock().await;
    targets
        .iter()
        .map(|t| {
            let s = mgr.get_session(&t.session_id).map_err(|_| "expired")?;
            if s.input_tx.is_closed() {
                return Err("expired");
            }
            let value = lookup(
                s.fleet_sample.lock().map_err(|_| "failed")?.as_ref(),
                &t.snapshot_id,
            )?
            .clone();
            Ok((s, value))
        })
        .collect()
}

fn request(
    provider: Provider,
    language: &str,
    targets: Vec<Target>,
    values: Vec<Value>,
) -> Request {
    let mut body = json!({});
    for (id, value) in ["E1", "E2", "E3"].into_iter().zip(values) {
        body[id] = value;
    }
    let mut req = provider::build(
        provider,
        body,
        language,
        PROMPT,
        [true, true, targets.len() == 3],
        true,
    );
    req.fleet = targets;
    req
}

#[tauri::command]
pub async fn ai_fleet_analysis(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    targets: Vec<Target>,
    provider: Option<Provider>,
    language: String,
) -> ResultOf<Analysis<()>> {
    validate(&session_id, &targets)?;
    let hosts = resolve(&ssh_mgr, &targets).await?;
    let owner = hosts[0].0.clone();
    let valid_until = hosts.iter().map(|(_, s)| s.created + SAMPLE_TTL).min();
    let payload = provider.map(|p| {
        request(
            p,
            &language,
            targets,
            hosts
                .into_iter()
                .map(|(_, sample)| sample.evidence)
                .collect(),
        )
    });
    finish_before(&owner, (), payload, valid_until)
}

// Recheck all nonces after key retrieval and discard late responses after a
// refresh or reconnect. No peer sessions are kept alive by an idle preview.
pub(in crate::ai) async fn send(
    manager: &Sessions,
    mut req: Request,
    key: &str,
) -> ResultOf<provider::Explanation> {
    let targets = std::mem::take(&mut req.fleet);
    let hosts = resolve(manager, &targets).await?;
    let third_closed = async {
        match hosts.get(2) {
            Some((s, _)) => s.input_tx.closed().await,
            None => std::future::pending().await,
        }
    };
    let result = tokio::select! {
        biased;
        _ = hosts[1].0.input_tx.closed() => return Err("expired"),
        _ = third_closed => return Err("expired"),
        result = provider::send(req,key) => result?,
    };
    resolve(manager, &targets).await?;
    if result.sources.len() != targets.len() {
        return Err("invalid");
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::super::{resources, summarize, Journal};
    use super::*;

    fn target(name: &str) -> Target {
        Target {
            session_id: name.into(),
            snapshot_id: format!("secret-{name}"),
        }
    }

    #[test]
    fn selection_is_bounded_unique_and_owner_first() {
        assert!(validate("a", &[target("a"), target("b")]).is_ok());
        assert!(validate("a", &[target("a"), target("b"), target("c")]).is_ok());
        for names in [
            vec![],
            vec!["a"],
            vec!["b", "a"],
            vec!["a", "b", "b"],
            vec!["a", "b", "c", "d"],
        ] {
            assert_eq!(
                validate("a", &names.into_iter().map(target).collect::<Vec<_>>()),
                Err("invalid")
            );
        }
    }

    #[test]
    fn missing_replaced_and_old_samples_cannot_authorize() {
        assert!(project(&summarize(None, Some(Journal::default()))).is_none());
        assert!(project(&summarize(resources::parse("epoch 1\ncores 2\n"), None)).is_none());
        let mut sample =
            project(&summarize(resources::parse("epoch 100\nroot 90%\n"), None)).unwrap();
        assert!(lookup(Some(&sample), &sample.id).is_ok());
        assert!(lookup(Some(&sample), "other").is_err());
        sample.created -= Duration::from_secs(301);
        assert!(lookup(Some(&sample), &sample.id).is_err());
    }

    #[test]
    fn projection_preserves_order_and_excludes_identifiers_and_site_data() {
        let mut j = Journal {
            captured: Some(4),
            incomplete: true,
            ..Default::default()
        };
        j.limits.root = 75;
        let first = project(&summarize(
            resources::parse("epoch 100\nroot 78%\n"),
            Some(j),
        ))
        .unwrap();
        let second = project(&summarize(resources::parse("epoch 200\nroot 0%\n"), None)).unwrap();
        let req = request(
            Provider::Qwen,
            "zh-CN",
            vec![target("private.example"), target("ops@host")],
            vec![first.evidence, second.evidence],
        );
        for word in [
            "private.example",
            "ops@host",
            "secret-",
            "http502",
            "days",
            "captured",
        ] {
            assert!(!req.body.contains(word));
        }
        let outer: Value = serde_json::from_str(&req.body).unwrap();
        let inner: Value =
            serde_json::from_str(outer["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(inner["E1"]["limits_pct"]["root"], 75);
        assert_eq!(inner["E1"]["sample"]["alerts"], json!(["root"]));
        assert_eq!(inner["E1"]["previous_open"], json!([]));
        assert_eq!(inner["E1"]["previous_check_incomplete"], true);
        assert_eq!(inner["E1"]["using_default_limits_due_to_read_error"], false);
        assert_eq!(inner["E2"]["sample"]["root_pct"], 0);
        assert!(inner["E2"]["previous_open"].is_null());
        assert!(inner["E2"]["previous_check_incomplete"].is_null());
        assert_eq!(inner["E2"]["using_default_limits_due_to_read_error"], true);
        assert!(inner["E3"].is_null());
        assert_eq!(req.available, [true, true, false]);
    }
}
