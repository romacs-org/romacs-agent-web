use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

const MAX_CACHE_ENTRIES: usize = 256;
const TAIL_BYTES: u64 = 32_768;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FileVersion {
    dev: u64,
    ino: u64,
    size: u64,
    mtime_ns: i128,
    ctime_ns: i128,
}

impl FileVersion {
    fn from_meta(meta: &std::fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            mtime_ns: i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec()),
            ctime_ns: i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerView {
    pub id: String,
    pub title: String,
    pub phase: String,
    pub activity: String,
    pub updated: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkflowRun {
    pub id: String,
    pub total: usize,
    pub finished: usize,
    pub workers: Vec<WorkerView>,
}

#[derive(Debug)]
pub enum WorkflowError {
    Invalid(&'static str),
    Unavailable,
}

#[derive(Clone)]
struct JournalSummary {
    total: usize,
    pending: Vec<(String, String, String)>,
}

#[derive(Default)]
pub struct WorkflowCache {
    journals: Mutex<HashMap<(PathBuf, FileVersion), JournalSummary>>,
    activities: Mutex<HashMap<(PathBuf, FileVersion), String>>,
}

fn is_valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn truncate_label(value: Option<&Value>, default: &str) -> String {
    match value.and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(s) => s.chars().take(120).collect(),
        None => default.to_owned(),
    }
}

fn fold_journal_summary(bytes: &[u8]) -> JournalSummary {
    let mut order: Vec<String> = Vec::new();
    let mut started: HashMap<String, (String, String)> = HashMap::new();
    let mut ended: HashSet<String> = HashSet::new();

    for line in bytes.split(|&b| b == b'\n') {
        let Ok(Value::Object(row)) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let Some(agent) = row.get("agentId").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_id(agent) {
            continue;
        }
        match row.get("type").and_then(Value::as_str) {
            Some("started") => {
                if !started.contains_key(agent) {
                    order.push(agent.to_owned());
                }
                started.insert(
                    agent.to_owned(),
                    (
                        truncate_label(row.get("label"), "Subagent"),
                        truncate_label(row.get("phase"), ""),
                    ),
                );
                ended.remove(agent);
            }
            Some("result" | "error" | "cancelled" | "failed" | "stopped") => {
                ended.insert(agent.to_owned());
            }
            _ => {}
        }
    }

    let total = started.len();
    let pending = order
        .into_iter()
        .filter(|id| !ended.contains(id))
        .filter_map(|id| {
            let (title, phase) = started.remove(&id)?;
            Some((id, title, phase))
        })
        .collect();
    JournalSummary { total, pending }
}

pub fn parse_worker_activity(tail: &[u8]) -> String {
    for line in tail.split(|&b| b == b'\n').rev() {
        let Ok(Value::Object(row)) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if row.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(Value::Object(message)) = row.get("message") else {
            continue;
        };
        if let Some(Value::Array(content)) = message.get("content") {
            for block in content.iter().rev() {
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    return truncate_label(block.get("name"), "Tool");
                }
            }
        }
        return "Replying".to_owned();
    }
    String::new()
}

pub fn sanitize_project_dir(cwd: &str) -> String {
    // Match Python `str(Path(cwd))` normalization (strip trailing slash unless `/`).
    let normalized = if cwd.len() > 1 {
        cwd.trim_end_matches('/')
    } else {
        cwd
    };
    normalized
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn cache_get<V: Clone>(
    map: &Mutex<HashMap<(PathBuf, FileVersion), V>>,
    key: &(PathBuf, FileVersion),
) -> Option<V> {
    map.lock().ok()?.get(key).cloned()
}

fn cache_put<V>(
    map: &Mutex<HashMap<(PathBuf, FileVersion), V>>,
    key: (PathBuf, FileVersion),
    val: V,
) {
    if let Ok(mut guard) = map.lock() {
        if guard.len() >= MAX_CACHE_ENTRIES {
            guard.clear();
        }
        guard.insert(key, val);
    }
}

fn read_journal(cache: &WorkflowCache, path: &Path, version: FileVersion) -> std::io::Result<JournalSummary> {
    let key = (path.to_path_buf(), version);
    if let Some(hit) = cache_get(&cache.journals, &key) {
        return Ok(hit);
    }
    let bytes = std::fs::read(path)?;
    let summary = fold_journal_summary(&bytes);
    cache_put(&cache.journals, key, summary.clone());
    Ok(summary)
}

fn read_worker_activity(cache: &WorkflowCache, path: &Path, version: FileVersion) -> std::io::Result<String> {
    let key = (path.to_path_buf(), version);
    if let Some(hit) = cache_get(&cache.activities, &key) {
        return Ok(hit);
    }
    let mut file = File::open(path)?;
    let size = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(size.saturating_sub(TAIL_BYTES)))?;
    let mut buf = Vec::with_capacity(size.min(TAIL_BYTES) as usize);
    file.read_to_end(&mut buf)?;
    let activity = parse_worker_activity(&buf);
    cache_put(&cache.activities, key, activity.clone());
    Ok(activity)
}

fn read_worker(cache: &WorkflowCache, run_dir: &Path, id: String, title: String, phase: String) -> WorkerView {
    let path = run_dir.join(format!("agent-{id}.jsonl"));
    let (mut activity, mut updated) = (String::new(), None);
    if let Ok(meta) = std::fs::symlink_metadata(&path)
        && meta.file_type().is_file()
    {
        if let Ok(act) = read_worker_activity(cache, &path, FileVersion::from_meta(&meta)) {
            activity = act;
        }
        updated = Some(meta.mtime() as f64 + (meta.mtime_nsec() as f64) / 1e9);
    }
    WorkerView {
        id,
        title,
        phase,
        activity,
        updated,
    }
}

fn resolve_workflows_root(sessions_dir: &Path, session: &str) -> Result<Option<PathBuf>, WorkflowError> {
    let parsed = Uuid::parse_str(session).map_err(|_| WorkflowError::Invalid("Invalid session"))?;
    if parsed.hyphenated().to_string() != session {
        return Err(WorkflowError::Invalid("Invalid session"));
    }
    let manifest_path = sessions_dir.join(session).join("manifest.json");
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read(&manifest_path).map_err(|_| WorkflowError::Unavailable)?;
    let info: Value = serde_json::from_slice(&raw).map_err(|_| WorkflowError::Invalid("Invalid manifest"))?;
    let Some(obj) = info.as_object() else {
        return Err(WorkflowError::Invalid("Invalid manifest"));
    };
    if obj.get("id").and_then(Value::as_str) != Some(session)
        || obj.get("harness").and_then(Value::as_str) != Some("claude")
    {
        return Ok(None);
    }
    let native = obj
        .get("harnessSession")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(session);
    if !is_valid_id(native) {
        return Ok(None);
    }
    let cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .ok_or(WorkflowError::Unavailable)?;
    let home = obj
        .get("configDir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::home_dir().join(".claude"));
    Ok(Some(
        home.join("projects")
            .join(sanitize_project_dir(cwd))
            .join(native)
            .join("subagents/workflows"),
    ))
}

fn read_workflow_run(cache: &WorkflowCache, entry: std::fs::DirEntry) -> Option<(i128, WorkflowRun)> {
    let name = entry.file_name().to_string_lossy().into_owned();
    if !name.starts_with("wf_") {
        return None;
    }
    let run_dir = entry.path();
    if std::fs::symlink_metadata(&run_dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(true)
    {
        return None;
    }
    let journal = run_dir.join("journal.jsonl");
    let meta = std::fs::symlink_metadata(&journal).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let version = FileVersion::from_meta(&meta);
    let mtime_ns = version.mtime_ns;
    let summary = read_journal(cache, &journal, version).ok()?;
    let finished = summary.total.saturating_sub(summary.pending.len());
    let workers = summary
        .pending
        .into_iter()
        .map(|(id, title, phase)| read_worker(cache, &run_dir, id, title, phase))
        .collect();
    Some((
        mtime_ns,
        WorkflowRun {
            id: name,
            total: summary.total,
            finished,
            workers,
        },
    ))
}

pub fn snapshot(
    cache: &WorkflowCache,
    sessions_dir: &Path,
    session: &str,
) -> Result<Vec<WorkflowRun>, WorkflowError> {
    let Some(root) = resolve_workflows_root(sessions_dir, session)? else {
        return Ok(Vec::new());
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let mut runs: Vec<(i128, WorkflowRun)> = entries
        .flatten()
        .filter_map(|entry| read_workflow_run(cache, entry))
        .collect();
    runs.sort_by_key(|b| std::cmp::Reverse(b.0));
    Ok(runs.into_iter().map(|(_, run)| run).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_journal_and_parses_worker_activity() {
        let journal = concat!(
            r#"{"type":"started","agentId":"a1","label":"check","phase":"Review"}"#, "\n",
            r#"{"type":"started","agentId":"a2","label":"build","phase":"Build"}"#, "\n",
            r#"{"type":"result","agentId":"a1"}"#, "\n",
            r#"{"type":"truncated"#,
        );
        let summary = fold_journal_summary(journal.as_bytes());
        assert_eq!(summary.total, 2);
        assert_eq!(
            summary.pending,
            vec![("a2".to_owned(), "build".to_owned(), "Build".to_owned())]
        );

        let worker = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}"#;
        assert_eq!(parse_worker_activity(worker.as_bytes()), "Read");
        assert_eq!(sanitize_project_dir("/my/project_1/"), "-my-project-1");
    }
}
