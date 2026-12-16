"""Scheduled Messages — backend routes, mounted at /api/plugins/scheduled-messages/.

Stores each scheduled message as one JSON file under
``$HERMES_HOME/plugin-data/scheduled-messages/messages/`` and books a one-shot,
no-agent Hermes cron job for it. The job runs a small stub script in
``$HERMES_HOME/scripts/scheduled-messages/`` (cron only runs scripts from that
folder), which resumes the target session with the stored text.

Author: Sadegh Valian. License: MIT.
"""
import json
import os
import re
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from hermes_constants import get_hermes_home

router = APIRouter()

PLUGIN = "scheduled-messages"
MAX_TEXT_CHARS = 20_000
MAX_ATTEMPTS = 4  # the first send + up to 3 retries, 30 minutes apart
SESSION_RE = re.compile(r"^[A-Za-z0-9._:-]{1,200}$")
_LOCK = threading.Lock()
_RUNNER_SOURCE = Path(__file__).resolve().parent.parent / "scripts" / "runner.py"
_STUB = '''# Scheduled Messages stub: one per message, run once by its cron job.
import pathlib
import runpy

runpy.run_path(str(pathlib.Path(__file__).with_name("_runner.py")))["fire"]({message_id!r})
'''


class NewMessage(BaseModel):
    session_id: str
    text: str
    run_at: str  # ISO 8601 with an offset
    retry: bool = False
    session_title: Optional[str] = None


def _home() -> Path:
    return Path(get_hermes_home())


def _data_dir() -> Path:
    path = _home() / "plugin-data" / PLUGIN / "messages"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _scripts_dir() -> Path:
    path = _home() / "scripts" / PLUGIN
    path.mkdir(parents=True, exist_ok=True)
    return path


def _write_json(path: Path, data: dict) -> None:
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _read_json(path: Path) -> Optional[dict]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _ensure_runner() -> None:
    """Install or refresh the shared runner next to the stubs."""
    target = _scripts_dir() / "_runner.py"
    source = _RUNNER_SOURCE.read_text(encoding="utf-8")
    try:
        if target.read_text(encoding="utf-8") == source:
            return
    except OSError:
        pass
    target.write_text(source, encoding="utf-8")


def _public(msg: dict) -> dict[str, Any]:
    keys = ("id", "session_id", "text", "run_at", "retry", "status", "attempts",
            "max_attempts", "last_error", "sent_at", "created_at", "updated_at")
    return {k: msg.get(k) for k in keys}


def _remove_job(job_id: Optional[str]) -> None:
    if not job_id:
        return
    from cron.jobs import remove_job

    try:
        remove_job(job_id)
    except Exception:
        pass  # already fired and gone


def _cleanup_files(message_id: str) -> None:
    for path in (_data_dir() / f"{message_id}.json", _data_dir() / f"{message_id}.txt",
                 _data_dir() / f"{message_id}.log", _scripts_dir() / f"{message_id}.py"):
        try:
            path.unlink()
        except OSError:
            pass


@router.get("/messages")
def list_messages(session_id: str = "") -> dict[str, Any]:
    items = []
    for path in _data_dir().glob("*.json"):
        msg = _read_json(path)
        if not msg or (session_id and msg.get("session_id") != session_id):
            continue
        items.append(_public(msg))
    items.sort(key=lambda m: m.get("run_at") or "")
    return {"messages": items}


@router.post("/messages")
def create_message(body: NewMessage) -> dict[str, Any]:
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "Message is empty.")
    if len(text) > MAX_TEXT_CHARS:
        raise HTTPException(400, f"Message is longer than {MAX_TEXT_CHARS} characters.")
    if not SESSION_RE.match(body.session_id):
        raise HTTPException(400, "Unknown session.")
    try:
        run_at = datetime.fromisoformat(body.run_at.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "Invalid time.") from None
    if run_at.tzinfo is None:
        raise HTTPException(400, "Time needs a timezone offset.")
    run_at = run_at.astimezone(timezone.utc).replace(microsecond=0)
    if run_at <= datetime.now(timezone.utc):
        raise HTTPException(400, "Pick a time in the future.")

    from cron.jobs import create_job

    message_id = uuid.uuid4().hex[:12]
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    msg = {
        "id": message_id, "session_id": body.session_id, "text": text,
        "run_at": run_at.isoformat(), "retry": bool(body.retry), "status": "scheduled",
        "attempts": 0, "max_attempts": MAX_ATTEMPTS if body.retry else 1,
        "last_error": None, "sent_at": None, "created_at": now, "updated_at": now, "job_id": None,
    }
    with _LOCK:
        _ensure_runner()
        (_scripts_dir() / f"{message_id}.py").write_text(_STUB.format(message_id=message_id), encoding="utf-8")
        title = (body.session_title or "").strip()[:60]
        try:
            job = create_job(
                prompt=None,
                schedule=run_at.isoformat(),
                name=f"Scheduled message · {title}" if title else "Scheduled message",
                repeat=1,
                deliver="local",
                script=f"{PLUGIN}/{message_id}.py",
                no_agent=True,
                catch_up=True,
            )
        except Exception as exc:
            _cleanup_files(message_id)
            raise HTTPException(500, f"Could not schedule: {exc}") from None
        msg["job_id"] = job.get("id") if isinstance(job, dict) else None
        _write_json(_data_dir() / f"{message_id}.json", msg)
    return {"message": _public(msg)}


@router.delete("/messages/{message_id}")
def delete_message(message_id: str) -> dict[str, Any]:
    if not re.fullmatch(r"[a-f0-9]{12}", message_id):
        raise HTTPException(404, "Not found.")
    with _LOCK:
        msg = _read_json(_data_dir() / f"{message_id}.json")
        if not msg:
            raise HTTPException(404, "Not found.")
        if msg.get("status") in {"scheduled", "retrying"}:
            _remove_job(msg.get("job_id"))
        _cleanup_files(message_id)
    return {"ok": True}
