use std::collections::HashMap;

use keyring::{Entry, Error as KeyringError};
use serde::Serialize;

pub const KEYRING_SERVICE: &str = "com.khanork.tama-noquiz";

pub const ALLOWED_SECRET_KEYS: &[&str] = &[
    "anthropic_api_key",
    "openrouter_api_key",
    "openai_api_key",
    "local_llm_api_key",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretLoadResult {
    pub available: bool,
    pub backend: String,
    pub error: Option<String>,
    pub secrets: HashMap<String, String>,
}

pub fn keyring_backend_label() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macOS Keychain"
    }
    #[cfg(target_os = "windows")]
    {
        "Windows Credential Manager"
    }
    #[cfg(target_os = "linux")]
    {
        "Linux Secret Service"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        "Unsupported OS"
    }
}

fn validate_secret_key(key: &str) -> Result<&'static str, String> {
    ALLOWED_SECRET_KEYS
        .iter()
        .copied()
        .find(|allowed| *allowed == key)
        .ok_or_else(|| format!("Unsupported secret key: {key}"))
}

fn format_keyring_error(action: &str, err: &KeyringError) -> String {
    let backend = keyring_backend_label();
    match err {
        KeyringError::NoStorageAccess(_) | KeyringError::PlatformFailure(_) => format!(
            "{backend} is unavailable ({err}). Unlock or install a system keyring / Secret Service daemon to store API keys securely."
        ),
        _ => format!("Failed to {action} in {backend}: {err}"),
    }
}

fn open_entry(account: &str) -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, account).map_err(|e| format_keyring_error("open keychain entry", &e))
}

fn set_and_verify_blocking(account: &str, value: &str) -> Result<(), String> {
    let entry = open_entry(account)?;
    entry
        .set_password(value)
        .map_err(|e| format_keyring_error("store secret", &e))?;

    // Immediately read back from the OS keychain to confirm real persistence
    // (required before removing any migrated plaintext entry from localStorage).
    let readback = entry
        .get_password()
        .map_err(|e| format_keyring_error("verify stored secret", &e))?;
    if readback != value {
        return Err(format!(
            "Verification failed after writing to {}: stored value did not match",
            keyring_backend_label()
        ));
    }

    Ok(())
}

fn get_blocking(account: &str) -> Result<Option<String>, String> {
    let entry = open_entry(account)?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(err) => Err(format_keyring_error("read secret", &err)),
    }
}

fn delete_blocking(account: &str) -> Result<(), String> {
    let entry = open_entry(account)?;
    match entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(err) => Err(format_keyring_error("delete secret", &err)),
    }
}

fn get_all_blocking() -> SecretLoadResult {
    let backend = keyring_backend_label().to_string();
    let mut secrets = HashMap::new();

    for &account in ALLOWED_SECRET_KEYS {
        match get_blocking(account) {
            Ok(Some(value)) if !value.trim().is_empty() => {
                secrets.insert(account.to_string(), value);
            }
            Ok(_) => {}
            Err(err) => {
                return SecretLoadResult {
                    available: false,
                    backend,
                    error: Some(err),
                    secrets: HashMap::new(),
                };
            }
        }
    }

    SecretLoadResult {
        available: true,
        backend,
        error: None,
        secrets,
    }
}

#[tauri::command]
pub async fn get_all_secrets() -> Result<SecretLoadResult, String> {
    tokio::task::spawn_blocking(get_all_blocking)
        .await
        .map_err(|e| format!("Keychain task error: {e}"))
}

#[tauri::command]
pub async fn get_secret(key: String) -> Result<Option<String>, String> {
    let account = validate_secret_key(key.trim())?;
    tokio::task::spawn_blocking(move || get_blocking(account))
        .await
        .map_err(|e| format!("Keychain task error: {e}"))?
}

#[tauri::command]
pub async fn set_secret(key: String, value: String) -> Result<(), String> {
    let account = validate_secret_key(key.trim())?;
    let trimmed = value.trim().to_string();
    if trimmed.is_empty() {
        return tokio::task::spawn_blocking(move || delete_blocking(account))
            .await
            .map_err(|e| format!("Keychain task error: {e}"))?;
    }
    tokio::task::spawn_blocking(move || set_and_verify_blocking(account, &trimmed))
        .await
        .map_err(|e| format!("Keychain task error: {e}"))?
}

#[tauri::command]
pub async fn delete_secret(key: String) -> Result<(), String> {
    let account = validate_secret_key(key.trim())?;
    tokio::task::spawn_blocking(move || delete_blocking(account))
        .await
        .map_err(|e| format!("Keychain task error: {e}"))?
}

#[tauri::command]
pub async fn clear_all_secrets() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        let mut first_error: Option<String> = None;
        for &account in ALLOWED_SECRET_KEYS {
            if let Err(err) = delete_blocking(account) {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
        match first_error {
            Some(err) => Err(err),
            None => Ok(()),
        }
    })
    .await
    .map_err(|e| format!("Keychain task error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_key_allowlist_accepts_known_keys_and_rejects_unknown_keys() {
        for &key in ALLOWED_SECRET_KEYS {
            assert_eq!(validate_secret_key(key), Ok(key));
        }
        assert!(validate_secret_key("arbitrary_key").is_err());
        assert!(validate_secret_key("").is_err());
        assert!(validate_secret_key("../etc/passwd").is_err());
    }

    #[test]
    fn backend_label_is_native_os_store_never_mock() {
        let label = keyring_backend_label();
        assert!(!label.to_ascii_lowercase().contains("mock"));
        #[cfg(target_os = "linux")]
        assert_eq!(label, "Linux Secret Service");
        #[cfg(target_os = "macos")]
        assert_eq!(label, "macOS Keychain");
        #[cfg(target_os = "windows")]
        assert_eq!(label, "Windows Credential Manager");
    }
}
