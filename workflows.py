"""Read Claude Workflow runs that continue outside the parent event stream."""
import json
import re
from functools import lru_cache
from pathlib import Path
from uuid import UUID


def _records(lines):
    for line in lines:
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            continue  # An append may still be in progress.
        if isinstance(row, dict):
            yield row


def _label(value, default):
    return value[:120] if isinstance(value, str) and value else default


def _fold(records):
    started, ended = {}, set()
    for row in records:
        agent = row.get("agentId")
        if not isinstance(agent, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", agent):
            continue
        if row.get("type") == "started":
            started[agent] = (_label(row.get("label"), "Subagent"), _label(row.get("phase"), ""))
            ended.discard(agent)
        elif row.get("type") in ("result", "error", "cancelled", "failed", "stopped"):
            ended.add(agent)
    return len(started), [(key, *value) for key, value in started.items() if key not in ended]


@lru_cache(maxsize=32)
def _journal(path, inode, size, modified):
    with path.open("rb") as stream:
        return _fold(_records(stream))


def _activity(lines):
    for row in _records(lines):
        message = row.get("message")
        if row.get("type") != "assistant" or not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, list):
            for block in reversed(content):
                if isinstance(block, dict) and block.get("type") == "tool_use":
                    return _label(block.get("name"), "Tool")
        return "Replying"
    return ""


def _worker(run, agent, title, phase):
    path = run / f"agent-{agent}.jsonl"
    activity, updated = "", None
    if not path.is_symlink() and path.is_file():
        stat = path.stat()
        updated = stat.st_mtime
        with path.open("rb") as stream:
            stream.seek(max(0, stat.st_size - 32768))
            activity = _activity(reversed(stream.read(32768).splitlines()))
    return dict(id=agent, title=title, phase=phase, activity=activity, updated=updated)


def _snapshot(path):
    stat = path.stat()
    total, pending = _journal(path, stat.st_ino, stat.st_size, stat.st_mtime_ns)
    return dict(id=path.parent.name, total=total, finished=total - len(pending),
                workers=[_worker(path.parent, *item) for item in pending])


def snapshot(sessions: Path, session: str) -> list[dict]:
    """Resolve a Romacs session to its current harness and return workflow metadata."""
    if str(UUID(session)) != session:
        raise ValueError("Invalid session")
    manifest = sessions / session / "manifest.json"
    if not manifest.is_file():
        return []
    info = json.loads(manifest.read_bytes())
    if not isinstance(info, dict):
        raise ValueError("Invalid manifest")
    if info.get("id") != session or info.get("harness") != "claude":
        return []
    native = info.get("harnessSession") or session
    if not isinstance(native, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", native):
        return []
    home = Path(info.get("configDir") or Path.home() / ".claude")
    project = re.sub("[^A-Za-z0-9]", "-", str(Path(info["cwd"])))
    root = home / "projects" / project / native / "subagents/workflows"
    journals = [p for p in root.glob("wf_*/journal.jsonl")
                if not p.parent.is_symlink() and not p.is_symlink() and p.is_file()]
    return [_snapshot(path) for path in sorted(journals, key=lambda p: p.stat().st_mtime, reverse=True)]
