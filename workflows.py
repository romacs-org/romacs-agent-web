"""Read Claude Workflow runs that continue outside the parent event stream."""
import json
import re
from functools import lru_cache
from pathlib import Path
from stat import S_ISREG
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


def _version(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


@lru_cache(maxsize=256)
def _journal(path, version):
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


@lru_cache(maxsize=256)
def _worker_activity(path, version):
    with path.open("rb") as stream:
        size = stream.seek(0, 2)
        stream.seek(max(0, size - 32768))
        return _activity(reversed(stream.read(32768).splitlines()))


def _worker(run, agent, title, phase):
    path = run / f"agent-{agent}.jsonl"
    activity, updated = "", None
    try:
        stat = path.lstat()
        if S_ISREG(stat.st_mode):
            activity = _worker_activity(path, _version(stat))
            updated = stat.st_mtime
    except FileNotFoundError:
        pass  # The journal may precede the worker file.
    return dict(id=agent, title=title, phase=phase, activity=activity, updated=updated)


def _runs(root):
    for path in root.glob("wf_*/journal.jsonl"):
        try:
            if path.parent.is_symlink():
                continue
            stat = path.lstat()
            if not S_ISREG(stat.st_mode):
                continue
            total, pending = _journal(path, _version(stat))
        except FileNotFoundError:
            continue  # A completed run can disappear between listing and opening.
        workers = [_worker(path.parent, *item) for item in pending]
        yield stat.st_mtime_ns, dict(id=path.parent.name, total=total,
                                    finished=total - len(pending), workers=workers)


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
    return [run for _, run in sorted(_runs(root), key=lambda pair: pair[0], reverse=True)]
