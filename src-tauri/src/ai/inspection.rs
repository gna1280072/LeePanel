use super::{
    begin_collect,
    certificate::{self, Certificate},
    evidence::{self, Evidence},
    history,
    provider::{self, Provider, Request},
    publish, read_sample,
    resources::{self, Resources},
    verify, Report, ResultOf, Sessions,
};
use crate::ssh::SshSession;
use serde::Serialize;
use serde_json::json;
use std::collections::BTreeMap;
use tauri::State;

pub mod guide;

const INSTRUCTION: &str = r#"Prioritize one finding from a single read-only Linux inspection in the requested language. E1: resource snapshot (CPU over two seconds, load averages, percentages). E2: selected loaded systemd units only. Inactive may be intentional. E3: optional site's last five minutes of sampled Nginx logs and configured public certificate, not a live TLS test. Missing, skipped or truncated data cannot prove health. Do not infer an upstream mapping, sustained load, causality, recovery or actions taken. No commands, links, markup or requests for secrets. Cite only available IDs. Return JSON only in plain prose: {"hypothesis":"priority and reason","missing":"limitations","check":"one manual read-only check","sources":["E1"]}."#;

type Services = BTreeMap<String, &'static str>;

fn services(raw: &str) -> Option<(i64, Services)> {
    let mut lines = raw.lines();
    let captured = lines
        .next()?
        .strip_prefix("epoch ")?
        .parse::<i64>()
        .ok()
        .filter(|n| (1..4_102_444_800).contains(n))?;
    let mut units = Services::new();
    for line in lines {
        let Some((id, state)) = line.split_once(' ') else {
            continue;
        };
        let Some(name) = id.strip_suffix(".service") else {
            continue;
        };
        if !supported_service(name) {
            continue;
        }
        let status = match state {
            "active" => "active",
            "inactive" => "inactive",
            "failed" => "failed",
            _ => "unknown",
        };
        if units.len() >= 32 {
            return None;
        }
        units.insert(name.to_owned(), status);
    }
    (!units.is_empty()).then_some((captured, units))
}

pub(super) fn supported_service(name: &str) -> bool {
    matches!(
        name,
        "nginx"
            | "php-fpm"
            | "mysql"
            | "mariadb"
            | "redis"
            | "redis-server"
            | "postgresql"
            | "docker"
    ) || name
        .strip_prefix("php")
        .and_then(|n| n.strip_suffix("-fpm"))
        .is_some_and(|v| {
            let (major, minor) = v.split_once('.').unwrap_or((v, "0"));
            [major, minor].iter().all(|part| {
                (1..=2).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
            })
        })
}

#[derive(Clone, Serialize)]
pub struct Finding<T> {
    state: &'static str,
    pub(super) data: Option<T>,
}

fn finding<T>(
    enabled: bool,
    data: Option<T>,
    assess: impl FnOnce(&T) -> &'static str,
) -> Finding<T> {
    let state = if !enabled {
        "skipped"
    } else {
        data.as_ref().map(assess).unwrap_or("incomplete")
    };
    Finding { state, data }
}

#[derive(Clone, Serialize)]
pub struct Inspection {
    pub(super) resources: Finding<Resources>,
    pub(super) services: Finding<Services>,
    pub(super) site: Finding<Evidence>,
    pub(super) certificate: Finding<Certificate>,
}

impl Inspection {
    pub(super) fn new(
        host: Option<Resources>,
        units: Option<Services>,
        with_site: bool,
        logs: Option<Evidence>,
        cert: Option<Certificate>,
    ) -> Self {
        Self {
            resources: finding(true, host, Resources::diagnosis),
            services: finding(true, units, |u| {
                if u.values().any(|s| matches!(*s, "failed" | "inactive")) {
                    "attention"
                } else if u.values().any(|s| *s == "unknown") {
                    "incomplete"
                } else {
                    "normal"
                }
            }),
            site: finding(with_site, logs, |e| {
                if e.http_502 > 0 {
                    "attention"
                } else if e.access.recent == 0 || e.access.unknown > 0 || e.access.truncated {
                    "incomplete"
                } else {
                    "normal"
                }
            }),
            certificate: finding(with_site, cert, |c| match c.diagnosis() {
                "valid" => "normal",
                "unknown" => "incomplete",
                _ => "attention",
            }),
        }
    }

    fn diagnosis(&self) -> &'static str {
        let states = [
            self.resources.state,
            self.services.state,
            self.site.state,
            self.certificate.state,
        ];
        if states.contains(&"attention") {
            "attention"
        } else if states.contains(&"incomplete") {
            "incomplete"
        } else {
            "normal"
        }
    }

    fn request(&self, provider: Provider, language: &str) -> Option<Request> {
        self.request_for(provider, language, None)
    }

    fn request_for(
        &self,
        provider: Provider,
        language: &str,
        symptom: Option<guide::Symptom>,
    ) -> Option<Request> {
        let resources = self
            .resources
            .data
            .as_ref()
            .filter(|r| r.available().contains(&true));
        let units = self
            .services
            .data
            .as_ref()
            .filter(|u| u.values().any(|s| *s != "unknown"));
        let site = self.site.data.as_ref().filter(|e| e.access.recent > 0);
        let cert = self
            .certificate
            .data
            .as_ref()
            .filter(|c| c.validity != "unknown" || c.covers.is_some());
        let available = [
            resources.is_some(),
            units.is_some(),
            site.is_some() || cert.is_some(),
        ];
        if !available.contains(&true) {
            return None;
        }
        // Only typed observations leave the device. No domain, paths, raw logs or SAN list.
        let mut facts = json!({
            "E1": resources, "E2": units,
            "E3": {"window_seconds":300,"site":site,"certificate":cert.map(|c|json!({
                "validity":c.validity,"days_left":c.days_left,"covers":c.covers
            }))}
        });
        let mut instruction = INSTRUCTION.to_string();
        if let Some(symptom) = symptom {
            facts["reported_symptom"] = json!(symptom);
            instruction.push_str(" The reported symptom is a user selection, not a finding. The operator ran individual checks at different times. Null evidence may be untested or unavailable. Explain how the available findings relate to the symptom and give a prioritized read-only follow-up.");
        }
        Some(provider::build(
            provider,
            facts,
            language,
            &instruction,
            available,
            false,
        ))
    }
}

async fn check<T>(
    s: &SshSession,
    script: &str,
    parse: impl FnOnce(&str) -> Option<(i64, T)>,
) -> Option<(i64, T)> {
    let raw = read_sample(s, &script.replace('\r', "")).await.ok()?;
    parse(&raw)
}

#[derive(Serialize)]
pub struct InspectionReport {
    #[serde(flatten)]
    report: Report<Inspection>,
    saved: Option<bool>,
}

#[tauri::command]
pub async fn ai_inspect(
    ssh_mgr: State<'_, Sessions>,
    db: State<'_, crate::DbPool>,
    session_id: String,
    save_history: Option<bool>,
    domain: String,
    provider: Provider,
    language: String,
) -> ResultOf<InspectionReport> {
    if !domain.is_empty() {
        crate::permissions::validate_domain(&domain).map_err(|_| "unsupported")?;
    }
    let (s, token) = begin_collect(&ssh_mgr, &session_id).await?;
    let (captured, report) = snapshot(&s, &domain).await?;
    verify(&ssh_mgr, &session_id, &s).await?;
    let diagnosis = report.diagnosis();
    let request = report.request(provider, &language);
    let report = publish(&s, token, captured, report, diagnosis, request)?;
    // Saving is independent of the model approval. Storage failures must not
    // suppress the fresh local inspection or trigger an automatic retry.
    let saved = save_history
        .filter(|save| *save)
        .map(|_| history::save(&db, &s, &domain, captured, &report.evidence).is_ok());
    Ok(InspectionReport { report, saved })
}

// Scheduled checks must never invalidate a pending AI approval or create one.
pub(super) async fn snapshot(s: &SshSession, domain: &str) -> ResultOf<(i64, Inspection)> {
    if !domain.is_empty() {
        crate::permissions::validate_domain(domain).map_err(|_| "unsupported")?;
    }
    // Each SSH channel has an independent byte limit and timeout. A missing
    // tool or unreadable site must not erase usable findings from the host.
    let (captured, report) = sample_selected(s, domain, None).await;
    Ok((captured.ok_or("failed")?, report))
}

// The guide invokes exactly one collector per click. Full inspections and
// scheduled checks retain the same parallel collection and per-channel bounds.
async fn sample_selected(
    s: &SshSession,
    domain: &str,
    step: Option<guide::Step>,
) -> (Option<i64>, Inspection) {
    use guide::Step;
    let enabled = |key| step.is_none() || step == Some(key);
    let (host, units, logs, cert) = tokio::join!(
        async {
            if !enabled(Step::Resources) {
                return None;
            }
            check(s, include_str!("resources.sh"), resources::parse).await
        },
        async {
            if !enabled(Step::Services) {
                return None;
            }
            check(s, include_str!("services.sh"), services).await
        },
        async {
            if domain.is_empty() || !enabled(Step::Site) {
                return None;
            }
            check(
                s,
                &format!("domain='{domain}'\n{}", include_str!("collect.sh")),
                evidence::parse,
            )
            .await
        },
        async {
            if domain.is_empty() || !enabled(Step::Certificate) {
                return None;
            }
            check(
                s,
                &format!("domain='{domain}'\n{}", include_str!("certificate.sh")),
                |raw| certificate::parse(raw, domain),
            )
            .await
        }
    );
    let captured = [
        host.as_ref().map(|v| v.0),
        units.as_ref().map(|v| v.0),
        logs.as_ref().map(|v| v.0),
        cert.as_ref().map(|v| v.0),
    ]
    .into_iter()
    .flatten()
    .max();
    let report = Inspection::new(
        host.map(|v| v.1),
        units.map(|v| v.1),
        !domain.is_empty(),
        logs.map(|v| v.1),
        cert.map(|v| v.1),
    );
    (captured, report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loaded_units_are_allowlisted_and_deduplicated() {
        let (_, units) = services("epoch 42\nnginx.service active\nmysql.service inactive\nphp8.3-fpm.service failed\nmysql.service inactive\nphpprivate-fpm.service active\nprivate.service active\nredis.service private").unwrap();
        assert_eq!(units.len(), 4);
        assert_eq!(units["php8.3-fpm"], "failed");
        assert_eq!(units["redis"], "unknown");
        let report = Inspection::new(None, Some(units), false, None, None);
        assert_eq!(report.services.state, "attention");
        assert_eq!(report.site.state, "skipped");
        assert_eq!(report.diagnosis(), "attention");
        let req = report.request(Provider::Qwen, "zh-CN").unwrap();
        assert_eq!(req.available, [false, true, false]);
        assert!(!req.body.contains("private"));
    }

    #[test]
    fn missing_data_is_never_a_clean_bill_of_health() {
        assert!(services("epoch 42\n").is_none());
        let report = Inspection::new(None, None, true, Some(Evidence::default()), None);
        assert_eq!(report.diagnosis(), "incomplete");
        assert_eq!(report.certificate.state, "incomplete");
        assert!(report.request(Provider::Qwen, "en").is_none());
    }

    #[test]
    fn certificate_is_usable_without_logs_and_hides_names() {
        let (_, cert) = certificate::parse(
            "epoch 123\nnotBefore 1\nnotAfter 122\nsan DNS:private.test",
            "private.test",
        )
        .unwrap();
        let report = Inspection::new(None, None, true, None, Some(cert));
        assert_eq!(report.diagnosis(), "attention");
        let req = report.request(Provider::DeepSeek, "en").unwrap();
        assert_eq!(req.available, [false, false, true]);
        assert!(req.body.contains("expired") && !req.body.contains("private.test"));
    }

    #[test]
    fn site_coverage_distinguishes_truncation_and_502s() {
        for (truncated, http_502, expected) in [
            (true, 0, "incomplete"),
            (false, 0, "normal"),
            (true, 1, "attention"),
        ] {
            let mut logs = Evidence::default();
            logs.access.recent = 5;
            logs.access.truncated = truncated;
            logs.http_502 = http_502;
            let report = Inspection::new(None, None, true, Some(logs), None);
            assert_eq!(report.site.state, expected);
        }
    }
}
