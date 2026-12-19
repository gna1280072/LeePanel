pub mod alerts;
mod certificate;
pub mod chat;
mod evidence;
pub mod history;
pub mod inspection;
pub mod keys;
mod provider;
use provider::Provider;
mod resources;

use crate::ssh::{session_open_channel, SshManager, SshSession};
use evidence::Evidence;
use russh::ChannelMsg;
use serde::Serialize;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::{oneshot, Mutex};

type Sessions = Arc<Mutex<SshManager>>;
type ResultOf<T> = Result<T, &'static str>;
const PREVIEW_TTL: Duration = Duration::from_secs(120);

// Only the desktop clock is shared with the webview. Never use an SSH
// host's timestamp for approvals. The monotonic check in start is authoritative.
fn preview_deadline_ms(deadline: Instant) -> u64 {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    (now + deadline.saturating_duration_since(Instant::now())).as_millis() as u64
}

// Owned by a single physical SSH connection, even if reconnect reuses session_id.
// Replacing Running drops its sender, cancelling the previous HTTP future.
#[derive(Default)]
pub enum Slot {
    #[default]
    Empty,
    Collecting(String),
    Preview {
        id: String,
        deadline: Instant,
        request: provider::Request,
    },
    Running {
        id: String,
        _cancel: oneshot::Sender<()>,
    },
}

impl Slot {
    fn begin(&mut self, token: String) -> ResultOf<()> {
        if matches!(self, Self::Running { .. }) {
            return Err("busy");
        }
        *self = Self::Collecting(token);
        Ok(())
    }

    fn preview(
        &mut self,
        token: &str,
        request: provider::Request,
        valid_until: Option<Instant>,
    ) -> ResultOf<u64> {
        if matches!(self, Self::Running { .. }) {
            return Err("busy");
        }
        let now = Instant::now();
        let limit = now + PREVIEW_TTL;
        let deadline = valid_until.map_or(limit, |end| end.min(limit));
        if deadline <= now {
            return Err("expired");
        }
        *self = Self::Preview {
            id: token.into(),
            deadline,
            request,
        };
        Ok(preview_deadline_ms(deadline))
    }

    fn schedule_expiration(&self, s: &SshSession) {
        let Self::Preview { id, deadline, .. } = self else {
            return;
        };
        let weak = Arc::downgrade(&s.ai);
        let expected = id.clone();
        let deadline = tokio::time::Instant::from_std(*deadline);
        tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            if let Some(owner) = weak.upgrade() {
                if let Ok(mut slot) = owner.lock() {
                    slot.expire_preview(&expected);
                }
            }
        });
    }

    fn expire_preview(&mut self, expected: &str) {
        if matches!(self, Self::Preview { id, .. } if id == expected) {
            *self = Self::Empty;
        }
    }

    fn start(&mut self, token: &str) -> ResultOf<(provider::Request, oneshot::Receiver<()>)> {
        let Self::Preview { id, deadline, .. } = self else {
            return Err("expired");
        };
        if id != token {
            return Err("expired");
        }
        if Instant::now() >= *deadline {
            *self = Self::Empty;
            return Err("expired");
        }
        let (tx, rx) = oneshot::channel();
        let next = Self::Running {
            id: id.clone(),
            _cancel: tx,
        };
        let Self::Preview { request, .. } = std::mem::replace(self, next) else {
            unreachable!()
        };
        Ok((request, rx))
    }

    fn cancel(&mut self, token: &str) -> bool {
        if matches!(self, Self::Preview{id,..}|Self::Running{id,..} if id==token) {
            *self = Self::Empty;
            return true;
        }
        false
    }
}

#[derive(Serialize)]
pub struct Report<T> {
    captured: i64,
    evidence: T,
    diagnosis: &'static str,
    preview: Option<String>,
    expires_at_ms: Option<u64>,
    token: String,
}

async fn current(manager: &Sessions, sid: &str) -> ResultOf<SshSession> {
    let s = manager
        .lock()
        .await
        .get_session(sid)
        .map_err(|_| "expired")?;
    if s.input_tx.is_closed() {
        return Err("expired");
    }
    Ok(s)
}

async fn verify(manager: &Sessions, sid: &str, s: &SshSession) -> ResultOf<()> {
    if !Arc::ptr_eq(&current(manager, sid).await?.ai, &s.ai) {
        return Err("expired");
    }
    Ok(())
}

async fn sample(s: &SshSession, script: &str) -> ResultOf<String> {
    let mut channel = session_open_channel(s).await.map_err(|_| "failed")?;
    channel.exec(true, script).await.map_err(|_| "failed")?;
    let mut output = Vec::new();
    let mut success = false;
    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Data { data } => {
                if output.len() + data.len() > 180_000 {
                    return Err("failed");
                }
                output.extend_from_slice(&data);
            }
            ChannelMsg::ExitStatus { exit_status } => success = exit_status == 0,
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if !success {
        return Err("failed");
    }
    String::from_utf8(output).map_err(|_| "failed")
}

async fn begin_collect(manager: &Sessions, sid: &str) -> ResultOf<(SshSession, String)> {
    let s = current(manager, sid).await?;
    let token = uuid::Uuid::new_v4().to_string();
    s.ai.lock().map_err(|_| "failed")?.begin(token.clone())?;
    Ok((s, token))
}

async fn read_sample(s: &SshSession, script: &str) -> ResultOf<String> {
    tokio::time::timeout(Duration::from_secs(15), sample(s, script))
        .await
        .map_err(|_| "failed")?
}

async fn collect<T>(
    manager: &Sessions,
    sid: &str,
    script: String,
    parse: impl FnOnce(&str) -> Option<(i64, T)>,
    describe: impl FnOnce(&T) -> (&'static str, Option<provider::Request>),
) -> ResultOf<Report<T>> {
    let (s, token) = begin_collect(manager, sid).await?;
    let data = read_sample(&s, &script).await?;
    let (captured, evidence) = parse(&data).ok_or("failed")?;
    verify(manager, sid, &s).await?;
    let (diagnosis, request) = describe(&evidence);
    publish(&s, token, captured, evidence, diagnosis, request)
}

fn publish<T>(
    s: &SshSession,
    token: String,
    captured: i64,
    evidence: T,
    diagnosis: &'static str,
    request: Option<provider::Request>,
) -> ResultOf<Report<T>> {
    let preview = request.as_ref().map(|r| r.body.clone());
    let mut slot = s.ai.lock().map_err(|_| "failed")?;
    // A later check can finish before this one. Never replace its preview.
    if !matches!(&*slot,Slot::Collecting(id) if id==&token) {
        return Err("expired");
    }
    let expires_at_ms = if let Some(request) = request {
        let expires = slot.preview(&token, request, None)?;
        slot.schedule_expiration(s);
        Some(expires)
    } else {
        *slot = Slot::Empty;
        None
    };
    Ok(Report {
        captured,
        evidence,
        diagnosis,
        preview,
        expires_at_ms,
        token,
    })
}

#[tauri::command]
pub async fn ai_collect(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    domain: String,
    language: String,
    provider: Provider,
) -> ResultOf<Report<Evidence>> {
    crate::permissions::validate_domain(&domain).map_err(|_| "unsupported")?;
    let script = format!(
        "domain='{domain}'\n{}",
        include_str!("collect.sh").replace('\r', "")
    );
    collect(&ssh_mgr, &session_id, script, evidence::parse, |e| {
        (
            e.diagnosis(),
            (e.http_502 > 0).then(|| provider::payload(provider, e, &language)),
        )
    })
    .await
}

#[tauri::command]
pub async fn ai_resources(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    language: String,
    provider: Provider,
) -> ResultOf<Report<resources::Resources>> {
    collect(
        &ssh_mgr,
        &session_id,
        include_str!("resources.sh").replace('\r', ""),
        resources::parse,
        |r| (r.diagnosis(), provider::resources(provider, r, &language)),
    )
    .await
}

#[tauri::command]
pub async fn ai_certificate(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    domain: String,
    language: String,
    provider: Provider,
) -> ResultOf<Report<certificate::Certificate>> {
    crate::permissions::validate_domain(domain.strip_prefix("*.").unwrap_or(&domain))
        .map_err(|_| "unsupported")?;
    let script = format!(
        "domain='{domain}'\n{}",
        include_str!("certificate.sh").replace('\r', "")
    );
    collect(
        &ssh_mgr,
        &session_id,
        script,
        |data| certificate::parse(data, &domain),
        |e| (e.diagnosis(), provider::certificate(provider, e, &language)),
    )
    .await
}

#[tauri::command]
pub async fn ai_analyze(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    token: String,
    api_key: Option<String>,
    use_saved: bool,
) -> ResultOf<provider::Explanation> {
    let api_key = api_key.map(zeroize::Zeroizing::new);
    let s = current(&ssh_mgr, &session_id).await?;
    let (body, rx) = s.ai.lock().map_err(|_| "failed")?.start(&token)?;
    let result = tokio::select! {
        biased;
        _=rx=>return Err("expired"),
        _=s.input_tx.closed()=>Err("expired"),
        output=async {
            let key=keys::resolve(body.provider,use_saved,api_key).await?;
            verify(&ssh_mgr,&session_id,&s).await?;
            if body.fleet.is_empty() {
                provider::send(body,key.trim()).await
            } else {
                alerts::overview::risk::send(&ssh_mgr, body, key.trim()).await
            }
        }=>output,
    };
    if !s.ai.lock().map_err(|_| "failed")?.cancel(&token) {
        return Err("expired");
    }
    verify(&ssh_mgr, &session_id, &s).await?;
    result
}

#[tauri::command]
pub async fn ai_cancel(
    ssh_mgr: State<'_, Sessions>,
    session_id: String,
    token: String,
) -> ResultOf<()> {
    let s = current(&ssh_mgr, &session_id).await?;
    s.ai.lock().map_err(|_| "failed")?.cancel(&token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_is_single_use_and_bound_to_connection() {
        let mut a = Slot::Preview {
            id: "a".into(),
            deadline: Instant::now() + PREVIEW_TTL,
            request: provider::payload(Provider::Qwen, &Evidence::default(), "en"),
        };
        assert!(Slot::default().start("a").is_err());
        assert!(a.start("other").is_err());
        let (body, mut rx) = a.start("a").unwrap();
        assert_eq!(
            body.body,
            provider::payload(Provider::Qwen, &Evidence::default(), "en").body
        );
        assert!(a.start("a").is_err());
        assert!(!a.cancel("other"));
        assert!(a.cancel("a"));
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        let mut old = Slot::Preview {
            id: "a".into(),
            deadline: Instant::now(),
            request: provider::payload(Provider::Qwen, &Evidence::default(), "en"),
        };
        assert!(old.start("a").is_err());
        assert!(matches!(old, Slot::Empty));
    }

    #[test]
    fn preview_cannot_outlive_the_evidence_or_extend_the_confirmation_window() {
        let request = || provider::payload(Provider::Qwen, &Evidence::default(), "en");
        let mut slot = Slot::Empty;
        let now = Instant::now();
        assert_eq!(slot.preview("a", request(), Some(now)), Err("expired"));
        let near = now + Duration::from_secs(15);
        slot.preview("a", request(), Some(near)).unwrap();
        assert!(matches!(slot, Slot::Preview { deadline, .. } if deadline == near));
        slot.preview("b", request(), Some(now + Duration::from_secs(600)))
            .unwrap();
        assert!(
            matches!(slot, Slot::Preview { deadline, .. } if deadline <= Instant::now() + PREVIEW_TTL)
        );
    }

    #[test]
    fn expiry_is_bound_to_the_unused_preview_only() {
        let mut slot = Slot::Preview {
            id: "new".into(),
            deadline: Instant::now() + PREVIEW_TTL,
            request: provider::payload(Provider::Qwen, &Evidence::default(), "en"),
        };
        slot.expire_preview("old");
        let (_, mut rx) = slot.start("new").unwrap();
        slot.expire_preview("new");
        assert_eq!(slot.begin("next".into()), Err("busy"));
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(slot.cancel("new"));
        slot.begin("next".into()).unwrap();
        slot.expire_preview("next");
        assert!(matches!(slot, Slot::Collecting(_)));
        slot = Slot::Preview {
            id: "next".into(),
            deadline: Instant::now() + PREVIEW_TTL,
            request: provider::payload(Provider::Qwen, &Evidence::default(), "en"),
        };
        slot.expire_preview("next");
        assert!(matches!(slot, Slot::Empty));
    }
}
