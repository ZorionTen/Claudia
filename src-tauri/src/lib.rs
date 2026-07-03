// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{Emitter, Manager, State};
use uuid::Uuid;

// ==========================================================================
// Session / App State
// ==========================================================================

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Session {
    id: String,
    name: String,
    directory: String,
    model: String,
    effort: String,
    mode: String,
    created_at: DateTime<Utc>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct AppState {
    sessions: Vec<Session>,
    current_directory: Option<String>,
    last_id: u32,
}

/// Tracks live `claude` child processes, keyed by session id, so a running
/// stream can be cancelled by the user. The `Mutex` import already exists.
#[derive(Default)]
struct RunningProcesses(Mutex<HashMap<String, std::process::Child>>);

/// Loopback MCP permission server config, set once at startup.
#[derive(Clone, Default)]
struct PermissionConfig {
    port: u16,
    token: String,
}

/// A decision delivered from the GUI back to a waiting permission request.
struct PermissionDecision {
    behavior: String,
    updated_input: Option<serde_json::Value>,
    message: Option<String>,
}

/// In-flight permission prompts + tools the user chose to always allow.
#[derive(Default)]
struct PermissionState {
    pending: Mutex<HashMap<String, mpsc::Sender<PermissionDecision>>>,
    always_allow: Mutex<HashSet<String>>,
}

fn state_file(app_handle: &tauri::AppHandle) -> PathBuf {
    let app_data_dir = app_handle.path().app_data_dir().unwrap_or_else(|_| {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
        PathBuf::from(home).join(".claudia")
    });
    let _ = fs::create_dir_all(&app_data_dir);
    app_data_dir.join("state.json")
}

fn load_state(app_handle: &tauri::AppHandle) -> AppState {
    let path = state_file(app_handle);
    if path.exists() {
        let content = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&content).unwrap_or_default()
    } else {
        AppState::default()
    }
}

fn save_state(app_handle: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    let path = state_file(app_handle);
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

// ==========================================================================
// Claude Chat / Non-Interactive Commands
// ==========================================================================

fn claude_data_dir() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/home".to_string());
    PathBuf::from(home).join(".claude")
}

/// Encode an absolute directory path the same way Claude Code does for its
/// `~/.claude/projects/<encoded>` folders: every non-alphanumeric byte → '-'.
fn normalize_project_dir(directory: &str) -> String {
    directory
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn claude_binary() -> PathBuf {
    std::env::var("CLAUDE_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| "/home".to_string());
            PathBuf::from(home).join(".local/bin/claude")
        })
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ClaudeSessionInfo {
    session_id: String,
    name: Option<String>,
    directory: String,
    created_at: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ChatMessage {
    role: String,
    content: String,
    timestamp: Option<String>,
    model: Option<String>,
    tokens_used: Option<u32>,
    total_tokens: Option<u32>,
    context_tokens: Option<u32>,
}

#[tauri::command]
fn send_message_stream(
    app_handle: tauri::AppHandle,
    state: State<RunningProcesses>,
    directory: String,
    message: String,
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    session_id: Option<String>,
    resume: Option<bool>,
    allowed_tools: Option<Vec<String>>,
    perm: State<PermissionConfig>,
) -> Result<(), String> {
    let mut cmd = Command::new(claude_binary());
    cmd.current_dir(&directory);
    cmd.arg("-p");
    cmd.arg("--verbose");
    cmd.arg("--output-format");
    cmd.arg("stream-json");
    cmd.arg("--include-partial-messages");

    if let Some(m) = model {
        cmd.arg("--model");
        cmd.arg(m);
    }
    if let Some(e) = effort {
        cmd.arg("--effort");
        cmd.arg(e);
    }
    let bypass = mode.as_deref() == Some("bypassPermissions");
    if let Some(mo) = mode {
        cmd.arg("--permission-mode");
        cmd.arg(mo);
    }
    if let Some(tools) = allowed_tools {
        if !tools.is_empty() {
            cmd.arg("--allowedTools");
            cmd.arg(tools.join(","));
        }
    }
    // Interactive-only tools have no UI in this headless wrapper; disable them so
    // Claude asks questions as plain chat text the user can reply to by typing.
    cmd.arg("--disallowedTools");
    cmd.arg("AskUserQuestion");
    // Route permission decisions to our in-app MCP prompt server so the GUI can
    // approve/deny each tool live (skipped when the user bypasses permissions).
    if !bypass && perm.port != 0 {
        let mcp_config = serde_json::json!({
            "mcpServers": {
                "claudia": {
                    "type": "http",
                    "url": format!("http://127.0.0.1:{}/mcp", perm.port),
                    "headers": { "Authorization": format!("Bearer {}", perm.token) }
                }
            }
        })
        .to_string();
        cmd.arg("--permission-prompt-tool");
        cmd.arg("mcp__claudia__approve");
        cmd.arg("--mcp-config");
        cmd.arg(mcp_config);
    }
    if let Some(sid) = session_id.clone() {
        if resume.unwrap_or(false) {
            cmd.arg("--resume");
            cmd.arg(sid);
        } else {
            cmd.arg("--session-id");
            cmd.arg(sid);
        }
    }

    cmd.arg(&message);

    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn claude: {}", e))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    let key = session_id.clone().unwrap_or_else(|| "default".to_string());
    state.0.lock().unwrap().insert(key.clone(), child);

    // Forward stderr to the UI — this is where the CLI prints API-failure /
    // retry / countdown messages, which otherwise look like a frozen GUI.
    let stderr_handle = app_handle.clone();
    let stderr_key = key.clone();
    thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        let reader = BufReader::new(stderr);
        for line in reader.lines().flatten() {
            if line.trim().is_empty() {
                continue;
            }
            let _ = stderr_handle.emit(
                "claude-stream-event",
                serde_json::json!({
                    "event_type": "stderr",
                    "data": line,
                    "session_id": stderr_key,
                }),
            );
        }
    });

    let app_handle_clone = app_handle.clone();
    let stream_key = key.clone();
    thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            if let Ok(line) = line {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                    let event_type = json
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    let _ = app_handle_clone.emit(
                        "claude-stream-event",
                        serde_json::json!({
                            "event_type": event_type,
                            "data": line,
                            "session_id": stream_key,
                        }),
                    );
                } else {
                    let _ = app_handle_clone.emit(
                        "claude-stream-event",
                        serde_json::json!({
                            "event_type": "raw",
                            "data": line,
                            "session_id": stream_key,
                        }),
                    );
                }
            }
        }

        let app_state = app_handle_clone.state::<RunningProcesses>();
        let removed = app_state.0.lock().unwrap().remove(&stream_key);
        let success = match removed {
            Some(mut c) => c.wait().map(|s| s.success()).unwrap_or(false),
            None => false,
        };
        let _ = app_handle_clone.emit(
            "claude-stream-done",
            serde_json::json!({
                "success": success,
                "session_id": stream_key,
            }),
        );
    });

    Ok(())
}

#[tauri::command]
fn cancel_stream(state: State<RunningProcesses>, session_id: Option<String>) -> Result<(), String> {
    let key = session_id.unwrap_or_else(|| "default".to_string());
    if let Some(mut child) = state.0.lock().unwrap().remove(&key) {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
fn list_claude_sessions(directory: String) -> Result<Vec<ClaudeSessionInfo>, String> {
    let data_dir = claude_data_dir();
    let normalized = normalize_project_dir(&directory);
    let project_dir = data_dir.join("projects").join(&normalized);

    if !project_dir.exists() {
        return Ok(Vec::new());
    }

    let mut sessions = Vec::new();
    let entries = fs::read_dir(&project_dir)
        .map_err(|e| format!("Failed to read project dir: {}", e))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            let filename = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
            let content = fs::read_to_string(&path).unwrap_or_default();

            // Use file modified time as created_at
            let created_at = fs::metadata(&path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .map(|ms| {
                    let secs = ms / 1000;
                    let dt: DateTime<Utc> = DateTime::from_timestamp(secs as i64, 0).unwrap_or_default();
                    dt.to_rfc3339()
                });

            // Priority: custom-title > ai-title > agent-name > last-prompt > first user message
            let mut custom_title: Option<String> = None;
            let mut ai_title: Option<String> = None;
            let mut agent_name: Option<String> = None;
            let mut last_prompt: Option<String> = None;
            let mut first_user_msg: Option<String> = None;

            for line in content.lines() {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(line) {
                    let event_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");

                    match event_type {
                        "custom-title" => {
                            if let Some(t) = json.get("customTitle").and_then(|v| v.as_str()) {
                                custom_title = Some(t.to_string());
                            }
                        }
                        "ai-title" => {
                            if let Some(t) = json.get("aiTitle").and_then(|v| v.as_str()) {
                                if ai_title.is_none() {
                                    ai_title = Some(t.to_string());
                                }
                            }
                        }
                        "agent-name" => {
                            if let Some(t) = json.get("agentName").and_then(|v| v.as_str()) {
                                if agent_name.is_none() {
                                    agent_name = Some(t.to_string());
                                }
                            }
                        }
                        "last-prompt" => {
                            if let Some(t) = json.get("lastPrompt").and_then(|v| v.as_str()) {
                                let trimmed = t.trim();
                                if !trimmed.is_empty() && !trimmed.starts_with("<command-name>") {
                                    last_prompt = Some(trimmed.chars().take(80).collect::<String>());
                                }
                            }
                        }
                        "user" => {
                            if first_user_msg.is_none() {
                                if let Some(msg) = json.get("message") {
                                    if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                                        for item in arr {
                                            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                                                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                                                    let trimmed = t.trim();
                                                    if !trimmed.starts_with("Base directory for this skill:")
                                                        && !trimmed.starts_with("<command-name>")
                                                        && !trimmed.starts_with("<system-reminder>")
                                                        && !trimmed.is_empty()
                                                        && trimmed.len() > 2
                                                    {
                                                        first_user_msg = Some(trimmed.chars().take(80).collect::<String>());
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }

            let name = custom_title.or(ai_title).or(agent_name).or(last_prompt).or(first_user_msg);

            sessions.push(ClaudeSessionInfo {
                session_id: filename,
                name,
                directory: directory.clone(),
                created_at,
            });
        }
    }

    // Sort by created_at descending (most recent first)
    sessions.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(sessions)
}

fn should_skip_user_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    // Skip system/command/skill messages
    if trimmed.starts_with("Base directory for this skill:") { return true; }
    if trimmed.starts_with("<command-name>") { return true; }
    if trimmed.starts_with("<system-reminder>") { return true; }
    if trimmed.starts_with("<local-command-caveat>") { return true; }
    if trimmed.starts_with("<local-command-stdout>") { return true; }
    if trimmed.starts_with("<ide_opened_file>") { return true; }
    if trimmed == "[Request interrupted by user]" { return true; }
    if trimmed == "[Request interrupted by user for tool use]" { return true; }
    if trimmed.contains("<command-name>") && trimmed.contains("</command-name>") { return true; }
    // Skip very long skill/instruction blocks (>500 chars starting with system-like patterns)
    if trimmed.len() > 500 && (trimmed.starts_with("#") || trimmed.starts_with("##")) {
        // Likely a skill/instruction markdown block, skip if it's not a normal user message
        // Only skip if it contains skill-like keywords
        let lower = trimmed.to_lowercase();
        if lower.contains("skill:") || lower.contains("mcp") || lower.contains("tool use") {
            return true;
        }
    }
    false
}

#[tauri::command]
fn load_claude_session_transcript(
    directory: String,
    session_id: String,
) -> Result<Vec<ChatMessage>, String> {
    let data_dir = claude_data_dir();
    let normalized = normalize_project_dir(&directory);
    let transcript_path = data_dir
        .join("projects")
        .join(&normalized)
        .join(format!("{}.jsonl", session_id));

    if !transcript_path.exists() {
        return Err("Transcript not found".to_string());
    }

    let content = fs::read_to_string(&transcript_path)
        .map_err(|e| format!("Failed to read transcript: {}", e))?;

    let mut messages: Vec<ChatMessage> = Vec::new();

    for line in content.lines() {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(line) {
            let event_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");

            if event_type == "assistant" {
                if let Some(msg) = json.get("message") {
                    let content_arr = msg.get("content").and_then(|v| v.as_array());
                    let model = msg.get("model").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let timestamp = json.get("timestamp").and_then(|v| v.as_str()).map(|s| s.to_string());

                    let mut text_parts: Vec<String> = Vec::new();

                    if let Some(arr) = content_arr {
                        for item in arr {
                            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                                if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                                    if !text.trim().is_empty() {
                                        text_parts.push(text.to_string());
                                    }
                                }
                            }
                        }
                    }

                    if !text_parts.is_empty() {
                        let usage = msg.get("usage");
                        let tokens_used = usage
                            .and_then(|u| u.get("output_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("output_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));
                        let total_tokens = usage
                            .and_then(|u| u.get("total_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("total_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));
                        let context_tokens = usage
                            .and_then(|u| u.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));

                        messages.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: text_parts.join("\n\n"),
                            timestamp,
                            model,
                            tokens_used,
                            total_tokens,
                            context_tokens,
                        });
                    }
                }
            } else if event_type == "user" {
                if let Some(msg) = json.get("message") {
                    let content_val = msg.get("content");
                    let timestamp = json.get("timestamp").and_then(|v| v.as_str()).map(|s| s.to_string());

                    let mut text_parts: Vec<String> = Vec::new();

                    if let Some(arr) = content_val.and_then(|v| v.as_array()) {
                        for item in arr {
                            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                                    if should_skip_user_text(t) {
                                        continue;
                                    }
                                    text_parts.push(t.to_string());
                                }
                            }
                            // Skip tool_result blocks entirely
                        }
                    } else if let Some(s) = content_val.and_then(|v| v.as_str()) {
                        if !should_skip_user_text(s) {
                            text_parts.push(s.to_string());
                        }
                    }

                    if !text_parts.is_empty() {
                        let usage = msg.get("usage");
                        let tokens_used = usage
                            .and_then(|u| u.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));
                        let total_tokens = usage
                            .and_then(|u| u.get("total_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("total_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));
                        let context_tokens = usage
                            .and_then(|u| u.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32))
                            .or_else(|| msg.get("input_tokens").and_then(|v| v.as_u64()).map(|v| v as u32));

                        messages.push(ChatMessage {
                            role: "user".to_string(),
                            content: text_parts.join("\n"),
                            timestamp,
                            model: None,
                            tokens_used,
                            total_tokens,
                            context_tokens,
                        });
                    }
                }
            }
        }
    }

    // 50-message limit: keep the most recent 50
    if messages.len() > 50 {
        let start = messages.len() - 50;
        Ok(messages[start..].to_vec())
    } else {
        Ok(messages)
    }
}

// ==========================================================================
// Existing session / directory commands
// ==========================================================================

#[tauri::command]
async fn pick_directory(app_handle: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let path = app_handle
        .dialog()
        .file()
        .blocking_pick_folder();
    Ok(path.map(|p| p.to_string()))
}

#[tauri::command]
fn get_current_directory(app_handle: tauri::AppHandle) -> Option<String> {
    load_state(&app_handle).current_directory
}

#[tauri::command]
fn set_current_directory(app_handle: tauri::AppHandle, directory: String) -> Result<(), String> {
    let mut state = load_state(&app_handle);
    state.current_directory = Some(directory);
    save_state(&app_handle, &state)
}

#[tauri::command]
fn get_sessions_for_directory(app_handle: tauri::AppHandle, directory: String) -> Vec<Session> {
    let state = load_state(&app_handle);
    state
        .sessions
        .into_iter()
        .filter(|s| s.directory == directory)
        .collect()
}

#[tauri::command]
fn create_session(
    app_handle: tauri::AppHandle,
    directory: String,
    name: Option<String>,
    model: String,
    effort: String,
    mode: String,
) -> Result<Session, String> {
    let mut state = load_state(&app_handle);
    state.last_id += 1;
    let session_name = name.unwrap_or_else(|| format!("Session {}", state.last_id));
    let session = Session {
        id: Uuid::new_v4().to_string(),
        name: session_name,
        directory: directory.clone(),
        model,
        effort,
        mode,
        created_at: Utc::now(),
    };
    state.sessions.push(session.clone());
    save_state(&app_handle, &state)?;
    Ok(session)
}

#[tauri::command]
fn update_session_model(
    app_handle: tauri::AppHandle,
    id: String,
    model: String,
) -> Result<Session, String> {
    let mut state = load_state(&app_handle);
    if let Some(s) = state.sessions.iter_mut().find(|s| s.id == id) {
        s.model = model;
        let updated = s.clone();
        save_state(&app_handle, &state)?;
        Ok(updated)
    } else {
        Err("Session not found".to_string())
    }
}

#[tauri::command]
fn update_session_effort(
    app_handle: tauri::AppHandle,
    id: String,
    effort: String,
) -> Result<Session, String> {
    let mut state = load_state(&app_handle);
    if let Some(s) = state.sessions.iter_mut().find(|s| s.id == id) {
        s.effort = effort;
        let updated = s.clone();
        save_state(&app_handle, &state)?;
        Ok(updated)
    } else {
        Err("Session not found".to_string())
    }
}

#[tauri::command]
fn update_session_mode(
    app_handle: tauri::AppHandle,
    id: String,
    mode: String,
) -> Result<Session, String> {
    let mut state = load_state(&app_handle);
    if let Some(s) = state.sessions.iter_mut().find(|s| s.id == id) {
        s.mode = mode;
        let updated = s.clone();
        save_state(&app_handle, &state)?;
        Ok(updated)
    } else {
        Err("Session not found".to_string())
    }
}

#[tauri::command]
fn rename_session(
    app_handle: tauri::AppHandle,
    id: String,
    name: String,
) -> Result<Session, String> {
    let mut state = load_state(&app_handle);
    if let Some(s) = state.sessions.iter_mut().find(|s| s.id == id) {
        s.name = name;
        let updated = s.clone();
        save_state(&app_handle, &state)?;
        Ok(updated)
    } else {
        Err("Session not found".to_string())
    }
}

#[tauri::command]
fn delete_session(app_handle: tauri::AppHandle, id: String) -> Result<(), String> {
    let mut state = load_state(&app_handle);
    state.sessions.retain(|s| s.id != id);
    save_state(&app_handle, &state)?;
    Ok(())
}

#[tauri::command]
fn delete_all_sessions_for_directory(
    app_handle: tauri::AppHandle,
    directory: String,
) -> Result<(), String> {
    let mut state = load_state(&app_handle);
    state.sessions.retain(|s| s.directory != directory);
    save_state(&app_handle, &state)?;
    Ok(())
}

#[tauri::command]
fn discover_claude_directories() -> Vec<String> {
    let mut results = Vec::new();
    let home = std::env::var("HOME").unwrap_or_else(|_| "/home".to_string());

    fn scan_dir(dir: &PathBuf, depth: u32, results: &mut Vec<String>) {
        if depth == 0 {
            return;
        }
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let claude_settings = path.join(".claude/settings.local.json");
                    if claude_settings.exists() {
                        results.push(path.to_string_lossy().to_string());
                    }
                    if depth > 1 {
                        scan_dir(&path, depth - 1, results);
                    }
                }
            }
        }
    }

    let scan_roots = [
        PathBuf::from(&home).join("Programs"),
        PathBuf::from(&home).join("projects"),
        PathBuf::from(&home).join("dev"),
        PathBuf::from(&home).join("workspace"),
        PathBuf::from(&home).join("code"),
        PathBuf::from(&home),
    ];

    for root in &scan_roots {
        if root.exists() {
            scan_dir(root, 2, &mut results);
        }
    }

    results.sort();
    results.dedup();
    results.truncate(50);
    results
}

#[tauri::command]
fn get_available_models() -> Vec<HashMap<String, String>> {
    vec![
        [("label".to_string(), "Default".to_string()), ("value".to_string(), "default".to_string())].into_iter().collect(),
        [("label".to_string(), "Opus 4.8".to_string()), ("value".to_string(), "opus".to_string())].into_iter().collect(),
        [("label".to_string(), "Sonnet 4.6".to_string()), ("value".to_string(), "sonnet".to_string())].into_iter().collect(),
        [("label".to_string(), "Haiku 4.5".to_string()), ("value".to_string(), "haiku".to_string())].into_iter().collect(),
    ]
}

/// Best-effort read of the model the user has configured as their default,
/// so the UI can show the real value instead of the word "Default".
#[tauri::command]
fn get_default_model() -> Option<String> {
    let home = std::env::var("HOME").ok()?;
    let candidates = [
        PathBuf::from(&home).join(".claude").join("settings.json"),
        PathBuf::from(&home).join(".claude.json"),
    ];
    for path in candidates {
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) {
                if let Some(m) = json.get("model").and_then(|v| v.as_str()) {
                    if !m.is_empty() {
                        return Some(m.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Mark a directory as trusted in ~/.claude.json (projects[path].hasTrustDialogAccepted),
/// the same flag the CLI's workspace-trust dialog sets. Pre-setting it means headless
/// runs never hit the trust prompt. Returns true if newly trusted, false if already.
#[tauri::command]
fn trust_directory(path: String) -> Result<bool, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "no home directory".to_string())?;
    let cfg = PathBuf::from(&home).join(".claude.json");

    // Missing file → start from an empty object (the CLI will fill in the rest).
    let content = fs::read_to_string(&cfg).unwrap_or_else(|_| "{}".to_string());
    let mut json: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("parse ~/.claude.json: {}", e))?;

    if !json.get("projects").map(|v| v.is_object()).unwrap_or(false) {
        json["projects"] = serde_json::json!({});
    }
    let projects = json["projects"].as_object_mut().unwrap();
    let entry = projects
        .entry(path.clone())
        .or_insert_with(|| serde_json::json!({}));
    if !entry.is_object() {
        *entry = serde_json::json!({});
    }
    let obj = entry.as_object_mut().unwrap();
    if obj
        .get("hasTrustDialogAccepted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return Ok(false); // already trusted — don't rewrite the file
    }
    obj.insert("hasTrustDialogAccepted".to_string(), serde_json::Value::Bool(true));

    // Write atomically (temp + rename) so a crash can't corrupt the config.
    let out = serde_json::to_string_pretty(&json).map_err(|e| format!("serialize: {}", e))?;
    let tmp = cfg.with_extension("json.claudia-tmp");
    fs::write(&tmp, out).map_err(|e| format!("write temp config: {}", e))?;
    fs::rename(&tmp, &cfg).map_err(|e| format!("replace ~/.claude.json: {}", e))?;
    Ok(true)
}

/// Read a text file for the in-app document viewer. Rejects large or binary files.
#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("Can't open file: {}", e))?;
    if meta.len() > 2_000_000 {
        return Err("File is too large to preview (over 2 MB).".to_string());
    }
    let bytes = fs::read(&path).map_err(|e| format!("Can't read file: {}", e))?;
    // A NUL byte in the first chunk is a reliable "this is binary" signal.
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Err("Not a text file — can't preview binary content.".to_string());
    }
    String::from_utf8(bytes).map_err(|_| "File is not valid UTF-8 text.".to_string())
}

/// Delete a Claude session transcript (.jsonl) from disk.
#[tauri::command]
fn delete_claude_session(directory: String, session_id: String) -> Result<(), String> {
    let data_dir = claude_data_dir();
    let normalized = normalize_project_dir(&directory);
    let transcript_path = data_dir
        .join("projects")
        .join(&normalized)
        .join(format!("{}.jsonl", session_id));
    if transcript_path.exists() {
        fs::remove_file(&transcript_path).map_err(|e| format!("Failed to delete session: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn get_effort_levels() -> Vec<HashMap<String, String>> {
    vec![
        [("label".to_string(), "Default".to_string()), ("value".to_string(), "default".to_string())].into_iter().collect(),
        [("label".to_string(), "Low".to_string()), ("value".to_string(), "low".to_string())].into_iter().collect(),
        [("label".to_string(), "Medium".to_string()), ("value".to_string(), "medium".to_string())].into_iter().collect(),
        [("label".to_string(), "High".to_string()), ("value".to_string(), "high".to_string())].into_iter().collect(),
        [("label".to_string(), "Very High".to_string()), ("value".to_string(), "xhigh".to_string())].into_iter().collect(),
        [("label".to_string(), "Maximum".to_string()), ("value".to_string(), "max".to_string())].into_iter().collect(),
    ]
}

#[tauri::command]
fn get_permission_modes() -> Vec<HashMap<String, String>> {
    vec![
        [("label".to_string(), "Default".to_string()), ("value".to_string(), "default".to_string())].into_iter().collect(),
        [("label".to_string(), "Accept Edits".to_string()), ("value".to_string(), "acceptEdits".to_string())].into_iter().collect(),
        [("label".to_string(), "Plan".to_string()), ("value".to_string(), "plan".to_string())].into_iter().collect(),
        [("label".to_string(), "Bypass Permissions".to_string()), ("value".to_string(), "bypassPermissions".to_string())].into_iter().collect(),
    ]
}

// ==========================================================================
// File tree + git status (for the directory sidebar)
// ==========================================================================

#[derive(Serialize)]
pub struct FsEntry {
    name: String,
    path: String,
    is_dir: bool,
    /// Branch name if this directory is itself a git repo root (nested repo/submodule).
    branch: Option<String>,
}

/// If `dir` is a git repo root, return its current branch.
fn repo_branch(dir: &std::path::Path) -> Option<String> {
    if !dir.join(".git").exists() {
        return None;
    }
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()?;
    if out.status.success() {
        let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if b.is_empty() {
            None
        } else {
            Some(b)
        }
    } else {
        None
    }
}

/// List the immediate children of a directory (dirs first, then files, alpha).
/// `.git` is skipped. Files are not read — this is for navigation only.
#[tauri::command]
fn list_dir(path: String) -> Result<Vec<FsEntry>, String> {
    let entries = fs::read_dir(&path).map_err(|e| format!("Failed to read dir: {}", e))?;
    let mut out: Vec<FsEntry> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" {
            continue;
        }
        let p = entry.path();
        let is_dir = p.is_dir();
        let branch = if is_dir { repo_branch(&p) } else { None };
        out.push(FsEntry {
            name,
            path: p.to_string_lossy().to_string(),
            is_dir,
            branch,
        });
    }
    out.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(out)
}

#[derive(Serialize)]
pub struct GitInfo {
    is_repo: bool,
    branch: Option<String>,
    root: Option<String>,
    /// Absolute file path -> two-char porcelain status code (e.g. "M", "??", "A").
    dirty: HashMap<String, String>,
}

/// Report whether `directory` is inside a git repo, its branch, and dirty files.
#[tauri::command]
fn git_info(directory: String) -> GitInfo {
    let run = |args: &[&str]| -> Option<String> {
        let out = Command::new("git")
            .arg("-C")
            .arg(&directory)
            .args(args)
            .output()
            .ok()?;
        if out.status.success() {
            // trim_end only: porcelain status lines start with a significant space.
            Some(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
        } else {
            None
        }
    };

    let root = match run(&["rev-parse", "--show-toplevel"]) {
        Some(r) if !r.is_empty() => r.trim().to_string(),
        _ => {
            return GitInfo {
                is_repo: false,
                branch: None,
                root: None,
                dirty: HashMap::new(),
            }
        }
    };

    let branch = run(&["rev-parse", "--abbrev-ref", "HEAD"]);
    let mut dirty = HashMap::new();
    if let Some(status) = run(&["status", "--porcelain"]) {
        for line in status.lines() {
            if line.len() < 4 {
                continue;
            }
            let code = line[..2].trim().to_string();
            let mut file = line[3..].to_string();
            // Renames look like "old -> new"; keep the new path.
            if let Some(idx) = file.find(" -> ") {
                file = file[idx + 4..].to_string();
            }
            let file = file.trim_matches('"').to_string();
            let abs = PathBuf::from(&root).join(&file);
            dirty.insert(abs.to_string_lossy().to_string(), code);
        }
    }

    GitInfo {
        is_repo: true,
        branch,
        root: Some(root),
        dirty,
    }
}

// ==========================================================================
// Permission-prompt MCP server (lets the GUI approve/deny tool calls live)
// ==========================================================================

/// Ask the GUI to decide on a tool call; blocks until the user answers.
fn decide_permission(
    app: &tauri::AppHandle,
    tool_name: &str,
    input: &serde_json::Value,
) -> serde_json::Value {
    let state = app.state::<PermissionState>();

    if state.always_allow.lock().unwrap().contains(tool_name) {
        return serde_json::json!({ "behavior": "allow", "updatedInput": input });
    }

    let request_id = Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel::<PermissionDecision>();
    state.pending.lock().unwrap().insert(request_id.clone(), tx);

    let _ = app.emit(
        "permission-request",
        serde_json::json!({
            "request_id": request_id,
            "tool_name": tool_name,
            "input": input,
        }),
    );
    eprintln!("[claudia perm] prompting: tool={} request_id={}", tool_name, request_id);

    let decision = rx.recv_timeout(Duration::from_secs(300)).ok();
    state.pending.lock().unwrap().remove(&request_id);
    eprintln!(
        "[claudia perm] answer request_id={}: {}",
        request_id,
        decision.as_ref().map(|d| d.behavior.as_str()).unwrap_or("TIMEOUT/none")
    );

    match decision {
        Some(d) if d.behavior == "allow" => {
            let ui = d.updated_input.unwrap_or_else(|| input.clone());
            serde_json::json!({ "behavior": "allow", "updatedInput": ui })
        }
        Some(d) => serde_json::json!({
            "behavior": "deny",
            "message": d.message.unwrap_or_else(|| "Denied by user".to_string())
        }),
        None => serde_json::json!({
            "behavior": "deny",
            "message": "Permission request timed out"
        }),
    }
}

/// Handle one MCP JSON-RPC request over HTTP (streamable-http transport).
fn handle_mcp_request(mut request: tiny_http::Request, app: &tauri::AppHandle, token: &str) {
    use std::io::Read;

    // The client may try to open a GET SSE stream; we don't need server push.
    if request.method() == &tiny_http::Method::Get {
        let _ = request.respond(tiny_http::Response::empty(tiny_http::StatusCode(405)));
        return;
    }

    let expected = format!("Bearer {}", token);
    let authorized = request
        .headers()
        .iter()
        .any(|h| h.field.equiv("Authorization") && h.value.as_str() == expected);
    if !authorized {
        let _ = request.respond(tiny_http::Response::empty(tiny_http::StatusCode(401)));
        return;
    }

    let mut body = String::new();
    let _ = request.as_reader().read_to_string(&mut body);
    let msg: serde_json::Value = serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let id = msg.get("id").cloned();
    eprintln!("[claudia perm] MCP {} (has_id={})", method, id.is_some());

    // Notifications (no id) get a bare 202 with no JSON-RPC body.
    if id.is_none() {
        let _ = request.respond(tiny_http::Response::empty(tiny_http::StatusCode(202)));
        return;
    }

    let result = match method {
        "initialize" => {
            let pv = msg
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-06-18");
            serde_json::json!({
                "protocolVersion": pv,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "claudia", "version": "0.1.0" }
            })
        }
        "tools/list" => serde_json::json!({
            "tools": [{
                "name": "approve",
                "description": "Decide whether a requested tool call is permitted.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "tool_name": { "type": "string" },
                        "input": { "type": "object" },
                        "tool_use_id": { "type": "string" }
                    }
                }
            }]
        }),
        "tools/call" => {
            let args = msg
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let tool_name = args
                .get("tool_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input = args
                .get("input")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let decision = decide_permission(app, &tool_name, &input);
            serde_json::json!({ "content": [{ "type": "text", "text": decision.to_string() }] })
        }
        _ => serde_json::json!({}),
    };

    let payload = serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
    let mut response = tiny_http::Response::from_string(payload);
    response.add_header(
        tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap(),
    );
    if method == "initialize" {
        response.add_header(
            tiny_http::Header::from_bytes(&b"Mcp-Session-Id"[..], &b"claudia-session"[..]).unwrap(),
        );
    }
    let _ = request.respond(response);
}

/// Start the loopback MCP permission server; returns its port + auth token.
fn start_permission_server(app_handle: tauri::AppHandle) -> PermissionConfig {
    let token = Uuid::new_v4().simple().to_string();
    let server = match tiny_http::Server::http("127.0.0.1:0") {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[claudia] permission server failed to start: {}", e);
            return PermissionConfig::default();
        }
    };
    let port = server.server_addr().to_ip().map(|a| a.port()).unwrap_or(0);
    let token_for_thread = token.clone();
    thread::spawn(move || {
        for request in server.incoming_requests() {
            let app = app_handle.clone();
            let tok = token_for_thread.clone();
            thread::spawn(move || handle_mcp_request(request, &app, &tok));
        }
    });
    PermissionConfig { port, token }
}

#[tauri::command]
fn respond_permission(
    state: State<PermissionState>,
    request_id: String,
    behavior: String,
    remember: Option<bool>,
    tool_name: Option<String>,
    updated_input: Option<serde_json::Value>,
    message: Option<String>,
) -> Result<(), String> {
    eprintln!(
        "[claudia perm] respond_permission request_id={} behavior={} remember={:?}",
        request_id, behavior, remember
    );
    if behavior == "allow" && remember.unwrap_or(false) {
        if let Some(tn) = tool_name {
            state.always_allow.lock().unwrap().insert(tn);
        }
    }
    let sender = state.pending.lock().unwrap().remove(&request_id);
    match sender {
        Some(tx) => {
            let _ = tx.send(PermissionDecision {
                behavior,
                updated_input,
                message,
            });
        }
        None => eprintln!(
            "[claudia perm] WARNING: no pending request for request_id={} (timed out or id mismatch)",
            request_id
        ),
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(RunningProcesses::default())
        .manage(PermissionState::default())
        .setup(|app| {
            let cfg = start_permission_server(app.handle().clone());
            app.manage(cfg);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            get_current_directory,
            set_current_directory,
            get_sessions_for_directory,
            create_session,
            update_session_model,
            update_session_effort,
            update_session_mode,
            rename_session,
            delete_session,
            delete_all_sessions_for_directory,
            discover_claude_directories,
            get_available_models,
            get_default_model,
            get_effort_levels,
            get_permission_modes,
            send_message_stream,
            cancel_stream,
            list_claude_sessions,
            load_claude_session_transcript,
            delete_claude_session,
            respond_permission,
            list_dir,
            git_info,
            trust_directory,
            read_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
