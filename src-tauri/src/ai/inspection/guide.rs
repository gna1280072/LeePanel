use super::{sample_selected, Inspection};
use crate::ai::{
    alerts::analysis::{finish_before, Analysis},
    current,
    provider::Provider,
    verify, ResultOf, Sessions, Slot,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use tauri::State;
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    Resources,
    Services,
    Site,
    Certificate,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Symptom {
    SlowHost,
    ServiceFailure,
    Http502,
    TlsWarning,
    SiteDown,
}

impl Symptom {
    fn steps(self) -> &'static [Step] {
        use Step::*;
        match self {
            Self::SlowHost => &[Resources, Services],
            Self::ServiceFailure => &[Services, Resources],
            Self::Http502 => &[Site, Services, Resources],
            Self::TlsWarning => &[Certificate, Services],
            Self::SiteDown => &[Services, Site, Certificate, Resources],
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Action {
    Start { symptom: Symptom, domain: String },
    Check { revision: String, step: Step },
    Clear { revision: String },
}

#[derive(Clone, Serialize)]
pub struct Progress {
    revision: String,
    steps: &'static [Step],
    // Missing key = not tried, null = attempted without a usable response.
    captured: BTreeMap<Step, Option<i64>>,
    evidence: Inspection,
}

// Owned by one physical SSH session. The webview can request a known step
// but cannot supply a script, replace a domain mid-plan or forge evidence.
pub struct Guide {
    started: Instant,
    domain: String,
    symptom: Symptom,
    progress: Progress,
    approval: Option<String>,
}

impl Guide {
    fn start(symptom: Symptom, domain: String) -> ResultOf<Self> {
        let steps = symptom.steps();
        if steps.contains(&Step::Site) || steps.contains(&Step::Certificate) {
            crate::permissions::validate_domain(&domain).map_err(|_| "unsupported")?;
        } else if !domain.is_empty() {
            return Err("unsupported");
        }
        let mut evidence = Inspection::new(None, None, false, None, None);
        evidence.resources.state = "skipped";
        evidence.services.state = "skipped";
        Ok(Self {
            started: Instant::now(),
            domain,
            symptom,
            progress: Progress {
                revision: Uuid::new_v4().to_string(),
                steps,
                captured: BTreeMap::new(),
                evidence,
            },
            approval: None,
        })
    }

    fn validate(&self, revision: &str, step: Option<Step>) -> ResultOf<()> {
        if self.progress.revision != revision || self.started.elapsed() >= LIFETIME {
            return Err("expired");
        }
        if step.is_some_and(|v| !self.progress.steps.contains(&v)) {
            return Err("unsupported");
        }
        Ok(())
    }

    fn revoke(&mut self, slot: &mut Slot) {
        if let Some(token) = self.approval.take() {
            slot.cancel(&token);
        }
    }

    fn record(&mut self, step: Step, at: Option<i64>, sample: Inspection) {
        let evidence = &mut self.progress.evidence;
        // A failed retry replaces that step's earlier result, never a peer's.
        match step {
            Step::Resources => evidence.resources = sample.resources,
            Step::Services => evidence.services = sample.services,
            Step::Site => evidence.site = sample.site,
            Step::Certificate => evidence.certificate = sample.certificate,
        }
        self.progress.captured.insert(step, at);
        self.progress.revision = Uuid::new_v4().to_string();
    }
}

#[tauri::command]
pub async fn ai_guide(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    action: Action,
) -> ResultOf<Option<Progress>> {
    let s = current(&ssh_mgr, &session_id).await?;
    let (revision, step, domain) = {
        let mut state = s.guide.lock().map_err(|_| "failed")?;
        let mut slot = s.ai.lock().map_err(|_| "failed")?;
        match action {
            Action::Start { symptom, domain } => {
                let next = Guide::start(symptom, domain)?;
                if let Some(previous) = state.as_mut() {
                    previous.revoke(&mut slot);
                }
                let result = next.progress.clone();
                *state = Some(next);
                return Ok(Some(result));
            }
            Action::Clear { revision } => {
                if let Some(guide) = state.as_mut().filter(|g| g.progress.revision == revision) {
                    guide.revoke(&mut slot);
                    *state = None;
                }
                return Ok(None);
            }
            Action::Check { revision, step } => {
                let guide = state.as_mut().ok_or("expired")?;
                guide.validate(&revision, Some(step))?;
                guide.revoke(&mut slot);
                (revision, step, guide.domain.clone())
            }
        }
    };
    let (at, sample) = sample_selected(&s, &domain, Some(step)).await;
    verify(&ssh_mgr, &session_id, &s).await?;
    let mut state = s.guide.lock().map_err(|_| "failed")?;
    let guide = state.as_mut().ok_or("expired")?;
    guide.validate(&revision, Some(step))?;
    let mut slot = s.ai.lock().map_err(|_| "failed")?;
    guide.revoke(&mut slot);
    guide.record(step, at, sample);
    Ok(Some(guide.progress.clone()))
}

#[tauri::command]
pub async fn ai_guide_analysis(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    revision: String,
    provider: Option<Provider>,
    language: String,
) -> ResultOf<Analysis<bool>> {
    let s = current(&ssh_mgr, &session_id).await?;
    let mut state = s.guide.lock().map_err(|_| "failed")?;
    let guide = state.as_mut().ok_or("expired")?;
    guide.validate(&revision, None)?;
    let request = guide.progress.evidence.request_for(
        provider.unwrap_or(Provider::Qwen),
        &language,
        Some(guide.symptom),
    );
    let result = finish_before(
        &s,
        request.is_some(),
        request.filter(|_| provider.is_some()),
        Some(guide.started + LIFETIME),
    )?;
    if result.token.is_some() {
        guide.approval = result.token.clone();
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{certificate, resources};

    #[test]
    fn plans_are_fixed_and_require_only_their_own_inputs() {
        use Symptom::*;
        assert_eq!(SlowHost.steps()[0], Step::Resources);
        assert_eq!(ServiceFailure.steps()[0], Step::Services);
        assert_eq!(Http502.steps()[0], Step::Site);
        assert_eq!(TlsWarning.steps()[0], Step::Certificate);
        assert_eq!(SiteDown.steps().len(), 4);
        for symptom in [Http502, TlsWarning, SiteDown] {
            for domain in ["", "https://example.com", "example.com'", "example.com\n"] {
                assert!(Guide::start(symptom, domain.into()).is_err());
            }
        }
        let g = Guide::start(SlowHost, String::new()).unwrap();
        assert!(g.validate(&g.progress.revision, Some(Step::Site)).is_err());
        assert!(Guide::start(SlowHost, "unused.example".into()).is_err());
        assert!(serde_json::from_str::<Action>(
            r#"{"kind":"check","revision":"r","step":"services","domain":"other"}"#
        )
        .is_err());
    }

    #[test]
    fn stale_steps_and_partial_retries_preserve_only_current_evidence() {
        let mut g = Guide::start(Symptom::SlowHost, String::new()).unwrap();
        let old = g.progress.revision.clone();
        assert!(g.progress.captured.is_empty());
        let (_, r) = resources::parse("epoch 42\nroot 95%\n").unwrap();
        g.record(
            Step::Resources,
            Some(42),
            Inspection::new(Some(r), None, false, None, None),
        );
        assert!(g.validate(&old, None).is_err());
        let (_, units) = super::super::services("epoch 43\nnginx.service failed").unwrap();
        g.record(
            Step::Services,
            Some(43),
            Inspection::new(None, Some(units), false, None, None),
        );
        assert_eq!(g.progress.evidence.resources.state, "attention");
        g.record(
            Step::Resources,
            None,
            Inspection::new(None, None, false, None, None),
        );
        assert_eq!(g.progress.evidence.resources.state, "incomplete");
        assert_eq!(g.progress.captured[&Step::Resources], None);
        assert_eq!(g.progress.captured[&Step::Services], Some(43));
        let req = g
            .progress
            .evidence
            .request_for(Provider::Qwen, "en", Some(g.symptom))
            .unwrap();
        assert_eq!(req.available, [false, true, false]);
        assert!(!req.body.contains("95"));
        g.started -= LIFETIME;
        assert!(g.validate(&g.progress.revision, None).is_err());
    }

    #[test]
    fn preview_contains_symptom_and_only_supported_facts() {
        let mut g = Guide::start(Symptom::TlsWarning, "private.example".into()).unwrap();
        assert!(g
            .progress
            .evidence
            .request_for(Provider::Qwen, "en", Some(g.symptom))
            .is_none());
        let (_, c) = certificate::parse(
            "epoch 100\nnotBefore 1\nnotAfter 99\nsan DNS:private.example",
            "private.example",
        )
        .unwrap();
        g.record(
            Step::Certificate,
            Some(100),
            Inspection::new(None, None, true, None, Some(c)),
        );
        let req = g
            .progress
            .evidence
            .request_for(Provider::DeepSeek, "zh-CN", Some(g.symptom))
            .unwrap();
        assert!(req.body.contains("tls_warning") && req.body.contains("expired"));
        assert!(!req.body.contains("private.example") && !req.body.contains(&g.progress.revision));
        assert_eq!(req.available, [false, false, true]);
        let mut slot = Slot::Preview {
            id: "ours".into(),
            deadline: Instant::now() + crate::ai::PREVIEW_TTL,
            request: req,
        };
        g.approval = Some("other".into());
        g.revoke(&mut slot);
        assert!(matches!(slot, Slot::Preview { .. }));
        g.approval = Some("ours".into());
        g.revoke(&mut slot);
        assert!(matches!(slot, Slot::Empty));
    }
}
