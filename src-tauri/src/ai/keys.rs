//! Provider-specific profiles. Only expose presence, never the stored credential.
use super::{
    provider::{self, Provider},
    ResultOf,
};
use crate::credentials::{self, CredKind};
use zeroize::Zeroizing;

fn profile(p: Provider) -> (&'static str, CredKind) {
    match p {
        Provider::Qwen => ("ai:dashscope.aliyuncs.com", CredKind::QwenBeijing),
        Provider::DeepSeek => ("ai:api.deepseek.com", CredKind::DeepSeek),
    }
}
type Secret = Zeroizing<String>;

// Native credential stores may prompt or block. Keep them off the GUI and async threads.
// Do not forward system keyring errors to the webview or application logs.
async fn keyring<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> ResultOf<T> {
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|_| "keyring")?
        .map_err(|_| "keyring")
}

async fn read(p: Provider) -> ResultOf<Option<Secret>> {
    let (id, kind) = profile(p);
    keyring(move || credentials::store_get(id, kind).map(|key| key.map(Zeroizing::new))).await
}

pub(super) async fn resolve(
    p: Provider,
    use_saved: bool,
    supplied: Option<Secret>,
) -> ResultOf<Secret> {
    match (use_saved, supplied) {
        (true, None) => read(p).await?.ok_or("missingKey"),
        (false, Some(key)) => {
            provider::validate_key(key.trim())?;
            Ok(key)
        }
        _ => Err("auth"),
    }
}

#[tauri::command]
pub async fn ai_key_status(provider: Provider) -> ResultOf<bool> {
    Ok(read(provider).await?.is_some())
}

#[tauri::command]
pub async fn ai_key_save(provider: Provider, api_key: String) -> ResultOf<()> {
    let key = Zeroizing::new(api_key);
    provider::validate_key(key.trim())?;
    let (id, kind) = profile(provider);
    keyring(move || credentials::store_set(id, kind, key.trim())).await
}

#[tauri::command]
pub async fn ai_key_delete(provider: Provider) -> ResultOf<()> {
    let (id, kind) = profile(provider);
    keyring(move || credentials::store_delete_single(id, kind)).await
}

#[tauri::command]
pub async fn ai_key_test(
    provider: Provider,
    use_saved: bool,
    api_key: Option<String>,
) -> ResultOf<()> {
    let key = resolve(provider, use_saved, api_key.map(Zeroizing::new)).await?;
    provider::send(provider::test_request(provider), key.trim())
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn saved_profile_is_isolated_and_requires_explicit_choice() {
        // credentials.rs uses an in-memory keyring for unit tests.
        ai_key_delete(Provider::Qwen).await.unwrap();
        assert!(!ai_key_status(Provider::Qwen).await.unwrap());
        assert_eq!(
            resolve(Provider::Qwen, true, None).await.err(),
            Some("missingKey")
        );
        ai_key_save(Provider::Qwen, " sk-fixture ".into())
            .await
            .unwrap();
        assert!(ai_key_status(Provider::Qwen).await.unwrap());
        assert_eq!(
            ai_key_save(Provider::Qwen, "sk-bad\nvalue".into()).await,
            Err("auth")
        );
        ai_key_save(Provider::DeepSeek, "sk-independent".into())
            .await
            .unwrap();
        assert_eq!(
            resolve(Provider::DeepSeek, true, None)
                .await
                .unwrap()
                .as_str(),
            "sk-independent"
        );
        ai_key_delete(Provider::DeepSeek).await.unwrap();
        assert!(!ai_key_status(Provider::DeepSeek).await.unwrap());
        credentials::store_delete(profile(Provider::Qwen).0).unwrap();
        assert_eq!(
            resolve(Provider::Qwen, true, None).await.unwrap().as_str(),
            "sk-fixture"
        );
        assert!(resolve(Provider::Qwen, false, None).await.is_err());
        assert!(
            resolve(Provider::Qwen, true, Some(Zeroizing::new("sk-once".into())))
                .await
                .is_err()
        );
        assert_eq!(
            resolve(
                Provider::Qwen,
                false,
                Some(Zeroizing::new("sk-once".into()))
            )
            .await
            .unwrap()
            .as_str(),
            "sk-once"
        );
        assert_eq!(
            resolve(Provider::Qwen, true, None).await.unwrap().as_str(),
            "sk-fixture"
        );
        ai_key_save(Provider::Qwen, "sk-replaced".into())
            .await
            .unwrap();
        assert_eq!(
            resolve(Provider::Qwen, true, None).await.unwrap().as_str(),
            "sk-replaced"
        );
        ai_key_delete(Provider::Qwen).await.unwrap();
        ai_key_delete(Provider::Qwen).await.unwrap();
        assert!(!ai_key_status(Provider::Qwen).await.unwrap());
    }

    #[tokio::test]
    async fn native_errors_are_redacted() {
        assert_eq!(
            keyring::<bool>(|| Err("native detail".into())).await,
            Err("keyring")
        );
    }

    #[test]
    fn connectivity_check_is_a_fixed_sample() {
        let req = provider::test_request(Provider::Qwen);
        let body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
        let facts: serde_json::Value =
            serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(
            facts,
            serde_json::json!({"language":"en","E1":{"cpu_pct":30,"cores":2,"load":[0.3,0.4,0.2]},"E2":null,"E3":null})
        );
    }
}
