"""Scheduled Messages — delivery runner.

Installed by the plugin to ``$HERMES_HOME/scripts/scheduled-messages/_runner.py``.
Each scheduled message has a tiny stub next to it (``<message_id>.py``) that a
one-shot, no-agent Hermes cron job runs at the scheduled time. The stub calls
``fire(message_id)``, which hands the work to a detached ``deliver`` process and
returns at once, so the cron script never runs into its timeout.

``deliver`` resumes the target session with the stored text, exactly like
``hermes chat --resume <session> --query-file <file> -Q``, then records the
outcome. Optional retries are limited to temporary OS process-creation failures.
Any failure after process startup is ambiguous and is never retried automatically.

Author: Sadegh Valian. License: MIT.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

PLUGIN = "scheduled-messages"
RETRY_DELAY_MINUTES = 30
LOG_TAIL_CHARS = 4000


def _home() -> Path:
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def _data_dir(home: Path) -> Path:
    return home / "plugin-data" / PLUGIN / "messages"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _read(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _hermes_argv(repo: Path) -> list[str]:
    """The user's own ``hermes`` launcher, wherever this install put it."""
    names = ["hermes.exe", "hermes.cmd", "hermes"] if os.name == "nt" else ["hermes"]
    for name in names:
        found = shutil.which(name)
        if found:
            return [found]
    for candidate in (
        repo / ".hermes" / "bin" / ("hermes.exe" if os.name == "nt" else "hermes"),
        Path.home() / ".local" / "bin" / "hermes",
    ):
        if candidate.is_file():
            return [str(candidate)]
    return [sys.executable, str(repo / "hermes_cli" / "main.py")]


def _repo_root() -> Path:
    import cron  # the cron bootstrap puts the Hermes checkout on sys.path

    return Path(cron.__file__).resolve().parents[1]


def fire(message_id: str) -> None:
    """Called by the cron stub. Starts the detached delivery and returns immediately."""
    home = _home()
    path = _data_dir(home) / f"{message_id}.json"
    msg = _read(path)
    if not msg or msg.get("status") in {"sent", "cancelled"}:
        return  # nothing to do; stay silent (empty stdout sends nothing)
    msg["status"] = "sending"
    msg["updated_at"] = _now().isoformat()
    _write(path, msg)

    repo = _repo_root()
    argv = [sys.executable, str(Path(__file__).resolve()), "--deliver", message_id, str(repo)]
    env = dict(os.environ, HERMES_HOME=str(home))
    kwargs: dict = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL,
                    "stderr": subprocess.DEVNULL, "env": env, "cwd": str(repo)}
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_GROUP | NO_WINDOW
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(argv, **kwargs)


def _schedule_retry(home: Path, msg: dict, repo: Path) -> str | None:
    sys.path.insert(0, str(repo))
    from cron.jobs import create_job

    run_at = (_now() + timedelta(minutes=RETRY_DELAY_MINUTES)).replace(microsecond=0)
    job = create_job(
        prompt=None,
        schedule=run_at.isoformat(),
        name=f"Scheduled message · retry {msg['attempts'] + 1}",
        repeat=1,
        deliver="local",
        script=f"{PLUGIN}/{msg['id']}.py",
        no_agent=True,
        catch_up=True,
    )
    msg["run_at"] = run_at.isoformat()
    return job.get("id") if isinstance(job, dict) else None


def deliver(message_id: str, repo: Path) -> None:
    home = _home()
    data = _data_dir(home)
    path = data / f"{message_id}.json"
    msg = _read(path)
    if not msg or msg.get("status") == "cancelled":
        return
    query = data / f"{message_id}.txt"
    query.write_text(msg["text"], encoding="utf-8")
    log_path = data / f"{message_id}.log"

    argv = _hermes_argv(repo) + ["chat", "--resume", msg["session_id"], "--query-file", str(query), "-Q"]
    env = dict(os.environ, HERMES_HOME=str(home))
    env.pop("PYTHONPATH", None)
    # Only a failure to spawn the child proves no Hermes turn has started.
    # Once Popen succeeds, any later error is ambiguous, including 429 and timeouts.
    spawn_error = None
    with open(log_path, "w", encoding="utf-8", errors="replace") as log:
        try:
            process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log,
                                       stderr=subprocess.STDOUT, env=env, cwd=str(Path.home()))
        except OSError as exc:
            spawn_error = exc
            code = None
        else:
            code = process.wait()
    output = log_path.read_text(encoding="utf-8", errors="replace")[-LOG_TAIL_CHARS:]

    msg = _read(path)  # re-read: the user may have removed it meanwhile
    if msg is None:
        return
    msg["attempts"] = int(msg.get("attempts", 0)) + 1
    msg["last_exit_code"] = code
    msg["updated_at"] = _now().isoformat()
    try:
        query.unlink()
    except OSError:
        pass

    if code == 0:
        msg["status"] = "sent"
        msg["sent_at"] = msg["updated_at"]
        msg["last_error"] = None
    else:
        lines = [ln.strip() for ln in output.splitlines() if ln.strip()]
        msg["last_error"] = (str(spawn_error) if spawn_error else (lines[-1] if lines else f"exit code {code}"))[:300]
        # EAGAIN/ENOMEM from process creation are explicitly pre-execution failures.
        import errno
        safe_to_retry = spawn_error is not None and spawn_error.errno in {errno.EAGAIN, errno.ENOMEM}
        can_retry = msg.get("retry") and safe_to_retry and msg["attempts"] < int(msg.get("max_attempts", 4))
        if can_retry and msg.get("status") != "cancelled":
            try:
                msg["job_id"] = _schedule_retry(home, msg, repo)
                msg["status"] = "retrying"
            except Exception as exc:  # noqa: BLE001 - recorded for the user, never raised
                msg["status"] = "failed"
                msg["last_error"] = f"retry could not be scheduled: {exc}"[:300]
        elif msg.get("status") != "cancelled":
            msg["status"] = "failed" if spawn_error else "uncertain"
    _write(path, msg)


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "--deliver":
        sys.path.insert(0, sys.argv[3])
        deliver(sys.argv[2], Path(sys.argv[3]))
