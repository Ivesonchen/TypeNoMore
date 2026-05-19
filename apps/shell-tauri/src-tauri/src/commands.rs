//! Tauri command surface. Names must stay in sync with
//! `packages/bridge/src/index.ts` (`TauriCommands`).

use tauri::State;

use crate::auth::{AccessToken, AuthError, AuthService, GitHubAccount, SsoStatus};
use crate::copilot::{
    CompleteRequest, CompleteResponse, CopilotError, CopilotService, CopilotStatus,
};
use crate::secrets::{self, SecretsError};
use crate::text_injection::{self, InjectionError};
use crate::whisper::{
    ComputeInfo, ModelInfo, TranscribeRequest, TranscribeResponse, WhisperError, WhisperService,
    WhisperStatus,
};

#[tauri::command]
pub async fn auth_sign_in_with_github(
    svc: State<'_, AuthService>,
    scopes: Option<Vec<String>>,
) -> Result<GitHubAccount, AuthError> {
    svc.sign_in_with_github(scopes).await
}

#[tauri::command]
pub async fn auth_sign_out(svc: State<'_, AuthService>) -> Result<(), AuthError> {
    svc.sign_out().await
}

#[tauri::command]
pub async fn auth_get_account(
    svc: State<'_, AuthService>,
) -> Result<Option<GitHubAccount>, AuthError> {
    svc.get_account().await
}

#[tauri::command]
pub async fn auth_get_access_token(
    svc: State<'_, AuthService>,
    audience: String,
) -> Result<AccessToken, AuthError> {
    svc.get_access_token(&audience).await
}

#[tauri::command]
pub async fn auth_check_sso(
    svc: State<'_, AuthService>,
    org: String,
) -> Result<SsoStatus, AuthError> {
    svc.check_sso_authorization(&org).await
}

#[tauri::command]
pub async fn copilot_complete(
    auth: State<'_, AuthService>,
    copilot: State<'_, CopilotService>,
    request: CompleteRequest,
) -> Result<CompleteResponse, CopilotError> {
    copilot.complete(&auth, request).await
}

#[tauri::command]
pub async fn copilot_status(
    auth: State<'_, AuthService>,
    copilot: State<'_, CopilotService>,
) -> Result<CopilotStatus, CopilotError> {
    Ok(copilot.status(&auth).await)
}

#[tauri::command]
pub fn secrets_set(key: String, value: String) -> Result<(), SecretsError> {
    secrets::set(&key, &value)
}

#[tauri::command]
pub fn secrets_get(key: String) -> Result<Option<String>, SecretsError> {
    secrets::get(&key)
}

#[tauri::command]
pub fn secrets_delete(key: String) -> Result<(), SecretsError> {
    secrets::delete(&key)
}

#[tauri::command]
pub async fn whisper_transcribe(
    svc: State<'_, WhisperService>,
    request: TranscribeRequest,
) -> Result<TranscribeResponse, WhisperError> {
    svc.transcribe(request).await
}

#[tauri::command]
pub async fn whisper_status(svc: State<'_, WhisperService>) -> Result<WhisperStatus, ()> {
    Ok(svc.status().await)
}

#[tauri::command]
pub async fn whisper_list_models(svc: State<'_, WhisperService>) -> Result<Vec<ModelInfo>, ()> {
    Ok(svc.list_models().await)
}

#[tauri::command]
pub async fn whisper_set_active_model(
    svc: State<'_, WhisperService>,
    id: String,
) -> Result<(), WhisperError> {
    svc.set_active_model(id).await
}

#[tauri::command]
pub async fn whisper_download_model(
    svc: State<'_, WhisperService>,
    id: String,
) -> Result<(), WhisperError> {
    svc.download_model(id).await
}

#[tauri::command]
pub async fn whisper_list_compute_modes(
    svc: State<'_, WhisperService>,
) -> Result<Vec<ComputeInfo>, ()> {
    Ok(svc.list_compute_modes().await)
}

#[tauri::command]
pub async fn whisper_set_active_compute(
    svc: State<'_, WhisperService>,
    id: String,
) -> Result<(), WhisperError> {
    svc.set_active_compute(id).await
}

#[tauri::command]
pub async fn whisper_download_compute_runtime(
    svc: State<'_, WhisperService>,
    id: String,
) -> Result<(), WhisperError> {
    svc.download_compute_runtime(id).await
}

#[tauri::command]
pub fn inject_text(text: String) -> Result<(), InjectionError> {
    text_injection::inject_text(&text)
}
