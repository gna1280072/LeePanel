use super::{resources::Resources, Evidence, ResultOf};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone, Copy, serde::Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Qwen,
    DeepSeek,
}

impl Provider {
    fn endpoint(self) -> &'static str {
        match self {
            Self::Qwen => "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
            Self::DeepSeek => "https://api.deepseek.com/chat/completions",
        }
    }
}
const INSTRUCTION: &str = r#"Explain the sampled Nginx 502 observations in the requested language. E1 refers to HTTP responses, E2 to upstream errors, E3 to the current nginx state. Sources are NOT correlated per request. Do not assume an upstream type, claim a confirmed cause or recovery, or provide commands, links or markup. Give one cautious hypothesis, missing evidence and a manual read-only check, in plain prose. Cite only available sources. Return JSON only: {"hypothesis":"...","missing":"...","check":"...","sources":["E1"]}."#;

const RESOURCE_INSTRUCTION: &str = r#"Explain one Linux resource snapshot in the requested language. E1: CPU usage over 2 seconds and 1/5/15 minute load averages. E2: memory and swap. E3: root filesystem space and inode usage. Null means unavailable. A single observation cannot establish a trend or cause. Load may include tasks waiting on I/O. Do not assume services, name processes, claim recovery or provide commands, links or markup. Give a cautious interpretation, limitations and one manual read-only check in plain prose. Cite at least one available source. Return JSON only: {"hypothesis":"...","missing":"...","check":"...","sources":["E1"]}."#;

pub struct Request {
    pub(super) fleet: Vec<super::alerts::overview::risk::Target>,
    pub provider: Provider,
    pub body: String,
    pub available: [bool; 3],
    pub require_first: bool,
}

pub fn payload(provider: Provider, e: &Evidence, lang: &str) -> Request {
    let summary = json!({
        "window_seconds":300,
        "E1":{"sample":e.access,"http_502":e.http_502},
        "E2":{"sample":e.error,"refused":e.refused,"timeout":e.timed_out,"missing_socket":e.missing_socket},
        "E3":e.nginx
    });
    build(
        provider,
        summary,
        lang,
        INSTRUCTION,
        [true, e.error.recent > 0, e.nginx != "unknown"],
        true,
    )
}

pub fn resources(provider: Provider, e: &Resources, lang: &str) -> Option<Request> {
    let available = e.available();
    if !available.contains(&true) {
        return None;
    }
    let summary = json!({
        "E1":{"cpu_pct":e.cpu_pct,"cores":e.cores,"load":e.load},
        "E2":{"memory_pct":e.memory_pct,"swap_pct":e.swap_pct,"swap_disabled":e.swap_disabled},
        "E3":{"root_pct":e.root_pct,"inode_pct":e.inode_pct}
    });
    Some(build(
        provider,
        summary,
        lang,
        RESOURCE_INSTRUCTION,
        available,
        false,
    ))
}

pub(super) fn build(
    provider: Provider,
    mut summary: Value,
    lang: &str,
    instruction: &str,
    available: [bool; 3],
    require_first: bool,
) -> Request {
    summary["language"] = json!(match lang {
        "zh-CN" | "zh-TW" | "ja" | "ko" | "de" | "fr" | "pt" | "ru" | "ar" => lang,
        _ => "en",
    });
    for (id, ok) in ["E1", "E2", "E3"].into_iter().zip(available) {
        if !ok {
            summary[id] = Value::Null;
        }
    }
    let mut body = json!({
        "max_tokens":700, "response_format":{"type":"json_object"},
        "messages":[{"role":"system","content":instruction},{"role":"user","content":summary.to_string()}]
    });
    match provider {
        Provider::Qwen => {
            body["model"] = json!("qwen-plus");
            body["enable_thinking"] = json!(false);
        }
        Provider::DeepSeek => {
            body["model"] = json!("deepseek-flash");
            body["thinking"] = json!({"type":"disabled"});
        }
    }
    Request {
        fleet: Vec::new(),
        provider,
        body: body.to_string(),
        available,
        require_first,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Explanation {
    hypothesis: String,
    missing: String,
    check: String,
    pub(super) sources: Vec<String>,
}

fn validate(raw: &[u8], available: [bool; 3], require_first: bool) -> Option<Explanation> {
    let data: Value = serde_json::from_slice(raw).ok()?;
    let choice = &data["choices"][0];
    if choice["finish_reason"] != "stop" {
        return None;
    }
    let x: Explanation = serde_json::from_str(choice["message"]["content"].as_str()?).ok()?;
    for field in [&x.hypothesis, &x.missing, &x.check] {
        if field.trim().is_empty()
            || field.chars().count() > 600
            || field.contains("://")
            || field.contains(['<', '>', '\u{0060}'])
            || field.chars().any(char::is_control)
        {
            return None;
        }
    }
    if (x.sources.is_empty() && available.contains(&true))
        || (require_first && !x.sources.iter().any(|id| id == "E1"))
        || x.sources.len() > 3
    {
        return None;
    }
    for (i, id) in x.sources.iter().enumerate() {
        let index = ["E1", "E2", "E3"].iter().position(|v| v == id)?;
        if !available[index] || x.sources[..i].contains(id) {
            return None;
        }
    }
    Some(x)
}

pub(super) fn test_request(provider: Provider) -> Request {
    build(
        provider,
        json!({"E1":{"cpu_pct":30, "cores":2, "load":[0.3,0.4,0.2]}}),
        "en",
        RESOURCE_INSTRUCTION,
        [true, false, false],
        false,
    )
}

pub(super) fn validate_key(key: &str) -> ResultOf<()> {
    if !key.starts_with("sk-")
        || !(4..=256).contains(&key.len())
        || !key.bytes().all(|v| v.is_ascii_graphic())
    {
        return Err("auth");
    }
    Ok(())
}

pub async fn send(request: Request, key: &str) -> ResultOf<Explanation> {
    validate_key(key)?;
    let Request {
        fleet: _,
        provider,
        body,
        available,
        require_first,
    } = request;
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| "network")?;
    let mut res = client
        .post(provider.endpoint())
        .bearer_auth(key)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| "network")?;
    match res.status().as_u16() {
        200 => {}
        401 | 403 => return Err("auth"),
        429 => return Err("limit"),
        _ => return Err("network"),
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| "network")? {
        if buf.len() + chunk.len() > 32 * 1024 {
            return Err("invalid");
        }
        buf.extend_from_slice(&chunk);
    }
    validate(&buf, available, require_first).ok_or("invalid")
}

pub fn certificate(
    provider: Provider,
    e: &super::certificate::Certificate,
    lang: &str,
) -> Option<Request> {
    if e.validity == "unknown" && e.covers.is_none() {
        return None;
    }
    let facts = json!({
        "E1":{"validity":e.validity,"days_left":e.days_left},
        "E2":{"primary_dns_covered":e.covers},
        "E3":{"path_hint":e.source,"pem_certificate_count":e.count}
    });
    Some(build(
        provider,
        facts,
        lang,
        r#"Explain the configured Nginx certificate in the requested language. E1 is validity at server time, E2 DNS SAN coverage, E3 path hint and file count. Never assume public deployment, renewal, chain trust, or that a single certificate means an incomplete chain. Give a cautious interpretation, limitations and a manual read-only check. No commands, links or markup. Cite only non-null sources. Return JSON only: {"hypothesis":"...","missing":"...","check":"...","sources":["E1"]}."#,
        [e.validity != "unknown", e.covers.is_some(), true],
        false,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn general_chat_cannot_cite_nonexistent_sources() {
        let response = |sources: Value| {
            json!({"choices":[{"finish_reason":"stop","message":{"content":json!({
            "hypothesis":"answer","missing":"limitations","check":"next","sources":sources
        }).to_string()}}]})
            .to_string()
            .into_bytes()
        };
        assert!(validate(&response(json!([])), [false; 3], false).is_some());
        assert!(validate(&response(json!(["E1"])), [false; 3], false).is_none());
        assert!(validate(&response(json!([])), [true; 3], false).is_none());
    }

    #[test]
    fn providers_are_bound_to_the_preview() {
        let req = test_request(Provider::DeepSeek);
        let v: Value = serde_json::from_str(&req.body).unwrap();
        assert_eq!(v["model"], "deepseek-flash");
        assert_eq!(v["thinking"]["type"], "disabled");
        assert!(v.get("enable_thinking").is_none());
        assert_eq!(
            req.provider.endpoint(),
            "https://api.deepseek.com/chat/completions"
        );
        assert!(serde_json::from_str::<Provider>(r#""custom""#).is_err());
    }
    #[test]
    fn validate_only_available_evidence() {
        let mut msg = json!({"hypothesis":"a","missing":"b","check":"c","sources":["E1","E2"]});
        let response = |x: &Value| {
            json!({"choices":[{"finish_reason":"stop","message":{"content":x.to_string()}}]})
                .to_string()
                .into_bytes()
        };
        assert!(validate(&response(&msg), [true; 3], true).is_some());
        assert!(validate(&response(&msg), [true, false, true], true).is_none());
        msg["sources"] = json!(["E3"]);
        assert!(validate(&response(&msg), [false, false, true], false).is_some());
        assert!(validate(&response(&msg), [true; 3], true).is_none());
        msg["sources"] = json!(["E1", "E4"]);
        assert!(validate(&response(&msg), [true; 3], true).is_none());
        msg["sources"] = json!(["E1"]);
        msg["command"] = json!("test");
        assert!(validate(&response(&msg), [true; 3], true).is_none());
        assert!(validate(b" ", [true; 3], true).is_none());
        assert!(
            !payload(Provider::Qwen, &Evidence::default(), "hidden text")
                .body
                .contains("hidden text")
        );
    }

    #[test]
    fn resource_payload_excludes_unknown_text() {
        let (_, mut r) = crate::ai::resources::parse("epoch 10\nsecret hidden\n").unwrap();
        assert!(resources(Provider::Qwen, &r, "en").is_none());
        r.root_pct = Some(92);
        let request = resources(Provider::Qwen, &r, "hidden").unwrap();
        assert!(!request.body.contains("hidden"));
        assert_eq!(request.available, [false, false, true]);
    }
}
