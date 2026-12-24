"""Student job helper for the ComputeManagement ledger (tracker item A9).

One file, standard library only (Python 3.10+), so it works the same on Colab and on lab machines.
Copy it next to your notebook, then:

    import cmjobs
    cm = cmjobs.Client()                      # CM_URL and CM_GROUP_KEY from the environment or Colab secrets
    print(cmjobs.format_balance(cm.balance()))
    data = cm.upload("train.jsonl")
    job = cm.submit("qlora-sft", {"base_model": "Qwen/Qwen2.5-3B", "epochs": 2, "batch_size": 8},
                    inputs=[data], max_wall_s=2 * 3600, idempotency_key="lab3-run1")
    job = cm.follow(job)                      # prints state changes and the log until the job ends
    print(cmjobs.explain_job(job))
    files = cm.download(job, "outputs")       # checks every file's SHA-256

Every call goes to the ledger's student routes (spec 01 §3) with your group key. Errors raise
`CmError`, whose message says in plain words what happened and what to do next.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

__version__ = "0.1.0"
__all__ = ["Client", "CmError", "DownloadError", "explain_job", "format_balance", "format_booking", "format_models", "format_seconds", "FINAL_STATES", "main",
           "STUDENT_COMMANDS", "StudentCommand", "Arg", "Preview", "BY_NAME", "BY_TOOL", "scrub", "student_route_allowed"]

#: States after which a job never changes. `released` and `expired` are jobs the cluster never took.
FINAL_STATES = frozenset({"succeeded", "failed", "cancelled", "infra_error", "released", "expired", "settled"})
#: Spec 01 §3: inputs up to 2 GB.
MAX_UPLOAD_BYTES = 2_000_000_000
_TIMEOUT_S = 30
_CHUNK = 1024 * 1024
_NAME_OK = re.compile(r"[^A-Za-z0-9._-]")
_SEGMENT = re.compile(r"^[A-Za-z0-9._-]+$")

JobRef = Union[str, Dict[str, Any]]


# ---------------------------------------------------------------- errors

class CmError(Exception):
    """A refused or failed call. `code` is the ledger's stable error code (spec 01 §8)."""

    def __init__(self, code: str, message: str, status: Optional[int] = None,
                 problem: Optional[Dict[str, Any]] = None, request_id: Optional[str] = None):
        self.code = code
        self.message = message
        self.status = status
        self.problem = problem or {}
        self.request_id = request_id
        super().__init__(message)

    def __str__(self) -> str:
        ref = f" (code {self.code}" + (f", request {self.request_id}" if self.request_id else "") + ")"
        return self.message + ref


class DownloadError(CmError):
    """An output file did not arrive intact."""


def _hours(seconds: Any) -> str:
    try:
        return format_seconds(int(seconds))
    except (TypeError, ValueError):
        return "?"


def _dh(seconds: Any) -> str:
    """Hours with one decimal, rounded down (`1.5 h`), as the student page shows a personal limit."""
    try:
        tenths = max(0, int(seconds)) // 360
    except (TypeError, ValueError):
        return "?"
    return f"{tenths // 10}.{tenths % 10} h"


def _friendly(code: str, status: Optional[int], p: Dict[str, Any]) -> str:
    """Turns a problem+json body into a sentence a student can act on."""
    detail = str(p.get("detail") or "").strip()
    if code == "unauthenticated":
        return ("Your key (group or personal) was not accepted. Check that you pasted the whole key (it starts with gk_). "
                "Ask your TA for a new group key if it was revoked or has expired; a personal key also stops when your teacher "
                "removes you or moves you to another group, so make a new one on /console/student.")
    if code == "insufficient_balance" and p.get("scope") == "student":
        card = f"for {p['card_class']} " if p.get("card_class") else ""
        return (f"Your personal limit {card}has {_dh(p.get('available_s'))} left and this job needs {_dh(p.get('requested_s'))}. "
                "Ask your teacher to raise it, or submit with less --max-wall (MAX_WALL_H in the notebook).")
    if code == "runs_exhausted" and p.get("scope") == "student":
        cap = f" (limit {p['runs_cap']})" if p.get("runs_cap") is not None else ""
        return (f"Your personal runs limit{cap} is used up (a run still in progress counts). "
                "Ask your teacher to raise it, or wait for a running job of yours to finish.")
    if code == "insufficient_balance":
        return (f"Your group doesn't have enough GPU time for this job: it needs {_hours(p.get('requested_s'))} "
                f"and {_hours(p.get('available_s'))} is left. Lower MAX_WALL_H, or ask your TA for a top-up.")
    if code == "runs_exhausted":
        return ("Your group has used all its job runs for this term (a run still in progress counts). "
                "Wait for a running job to finish, or ask your TA.")
    if code == "rate_limited":
        if "active jobs" in detail:
            return (f"Your group already has the most jobs it may run at once ({detail}). Wait for one to finish, "
                    "or cancel one with cm.cancel(job_id).")
        return f"Too many requests from your group key ({detail}). Wait a minute and try again."
    if code == "entrypoint_not_allowed":
        return f"This kind of job isn't allowed for your class: {detail}. Check the entrypoint name in the lab sheet."
    if code == "class_not_allowed":
        return f"That GPU type isn't available to your group: {detail}. Use card_class='a16' unless the lab says otherwise."
    if code == "group_paused":
        return "Your TA has paused your group, so it can't start jobs right now. Ask your TA."
    if code == "idempotency_conflict":
        return ("A job with this run name was already submitted with different settings or a different upload. "
                "Use a new RUN_NAME to start another run, or cm.jobs() to find the first one.")
    if code == "invalid_request":
        return f"The request was refused as invalid: {detail or 'check the parameters'}."
    if code == "outside_grant":
        field = str(p.get("field") or "").replace("params.", "")
        limits = " and ".join(f"{k} {p[k]}" for k in ("min", "max") if k in p)
        what = f"{field} is outside its limits ({limits})" if field and limits else detail
        return (f"The job was refused before anything was charged: {what}. "
                "Check the settings against the lab sheet.")
    if code == "not_found":
        return "No such job or file for your group. Check the id (it starts with job_ or gr_)."
    if code == "invalid_state" and str(p.get("booking_state") or "") == "booked":
        return f"Your booking hasn't started yet: {detail}. Submit the job once the window has opened."
    if code == "invalid_state" and p.get("booking_state"):
        return f"Your booking is over ({detail}), so it can't run jobs. Ask your TA for another booking."
    if code == "invalid_state":
        return f"That can't be done to the job in its current state: {detail or 'it may have finished already'}."
    if code == "no_free_slot":
        return f"Every bookable L20 is taken for part of that window: {detail}. Pick another window."
    if code == "model_not_available":
        menu = ", ".join(p.get("menu") or []) or "none yet"
        return (f"That base model isn't preloaded on the GPUs, so nothing was charged. Pick one from the menu ({menu}), "
                "or ask for it: cm.request_model('owner/name', 'qlora-sft', 'what it is for'). "
                "Your teacher answers within 2 days, and once it is added every group can use it.")
    if code == "no_queue_burst":
        return ("L4 jobs run only while your teacher has extra cloud GPUs switched on, and none are on now. "
                "Nothing was charged and no run was used. Submit with card_class='a16' instead, or ask your TA.")
    if code == "forbidden":
        return f"Your group key isn't allowed to do this: {detail}."
    if code == "upstream_error" and "refused the job" in detail:
        # A ledger without the params check signs anything; cm-api then refuses it and the reservation is released.
        return ("The cluster refused this job as submitted, so nothing was charged and no run was used. Usually a "
                "setting is outside its limits (for example epochs or batch_size); check them against the lab sheet.")
    if code in ("issuer_unavailable", "backend_unavailable", "upstream_error"):
        return ("The compute service is having trouble right now, so nothing was started or charged. "
                f"Try again in a few minutes; tell your TA if it keeps happening. ({detail})")
    if code == "internal_error":
        return "The compute service hit an internal error. Try again; tell your TA if it keeps happening."
    return f"The request failed with HTTP {status}: {detail or code}."


# ---------------------------------------------------------------- formatting

def format_seconds(s: int) -> str:
    """`42 s`, `7 min`, `1 h 05 min`. Rounds down, so time left is never overstated."""
    s = int(s)
    if s < 60:
        return f"{s} s"
    h, m = divmod(s // 60, 60)
    return f"{h} h {m:02d} min" if h else f"{m} min"


def format_balance(b: Dict[str, Any]) -> str:
    """Campus GPUs in hours; the cloud budget (decision D11) in HK$, which is how it is given and spent."""
    cloud = {c["card_class"]: c for c in b.get("cloud", [])}
    lines = [f"{x['card_class']}: {format_seconds(x['available_s'])} available"
             + (f", {format_seconds(x['reserved_s'])} held by running jobs" if x.get("reserved_s") else "")
             + f", {format_seconds(x['used_s'])} used" for x in b.get("balances", []) if x["card_class"] not in cloud]
    for c in cloud.values():
        hours_left = c["available_hkd"] / c["price_hkd_per_h"] if c["price_hkd_per_h"] else 0
        lines.append(f"cloud budget ({c['card_class']}): HK${c['available_hkd']:.2f} left of HK${c['granted_hkd']:.2f}"
                     + (f", HK${c['reserved_hkd']:.2f} held by running jobs" if c.get("reserved_hkd") else "")
                     + f" (about {hours_left:.0f} h at HK${c['price_hkd_per_h']}/h)")
    if not lines:
        lines = ["No GPU hours yet. Ask your TA."]
    lines.append(f"runs left: {b.get('runs_left', '?')}")
    if b.get("student"):
        lines.append(_format_student(b["student"], set(cloud)))
    return "\n".join(lines)


def _format_student(st: Dict[str, Any], skip: Any = ()) -> str:
    """A personal key's own limits inside the group (Q9b); `usable_now` already counts what the group has left."""
    parts = []
    for x in st.get("hours") or []:
        if x.get("card_class") in skip:
            continue
        cc = str(x.get("card_class")).upper()
        if x.get("cap_s") is None:
            held = f", {_dh(x['reserved_s'])} reserved" if x.get("reserved_s") else ""
            parts.append(f"{cc} no limit ({_dh(x.get('used_s') or 0)} used{held})")
        else:
            parts.append(f"{cc} {_dh(x.get('usable_now_s'))} usable now (limit {_dh(x['cap_s'])}, "
                         f"{_dh(x.get('used_s') or 0)} used, {_dh(x.get('reserved_s') or 0)} reserved)")
    runs = st.get("runs") or {}
    parts.append(f"runs {runs.get('usable_now')} usable (limit {runs['cap']})" if runs.get("cap") is not None else "runs no limit")
    return f"You ({st.get('email')}): " + "; ".join(parts)


def format_models(menu: List[Dict[str, Any]]) -> str:
    """The models your teacher has preloaded. Anything else: `Client.request_model`."""
    if not menu:
        return "No models are preloaded yet."
    width = max(len(m["model_id"]) for m in menu)
    return "\n".join(f"{m['model_id']:<{width}}  {', '.join(m['entrypoints'])}" + (f"  ({m['note']})" if m.get("note") else "") for m in menu)


def explain_job(job: Dict[str, Any], outputs: Optional[List[Dict[str, Any]]] = None) -> str:
    """One paragraph on how a job ended and what it cost. Pass `outputs` (from `cm.outputs`) for a failed job."""
    state = job.get("state")
    jid = job.get("job_id") or job.get("grant_id")
    settled = job.get("charged_s") is not None
    charged = _hours(job["charged_s"]) if settled else "the charge (still being settled)"
    ran = f"It ran for {_hours(job['wall_s'])}; " if job.get("wall_s") is not None else ""
    if job.get("booking_id") and state in ("succeeded", "failed", "cancelled"):
        # A job in a booking has no charge or run of its own: the booking pays for the time it holds the GPU.
        paid = f"It ran in booking {job['booking_id']}, which pays for the GPU time; no run was used."
        if state == "succeeded":
            return f"Job {jid} finished. {paid}"
        if state == "cancelled":
            return f"Job {jid} was cancelled. {paid}"
    if state == "succeeded":
        return f"Job {jid} finished. {ran}{charged} was charged and one run used."
    reason = str(job.get("reason") or "")
    if state == "failed" and reason == "an input was never uploaded":
        return (f"Job {jid} didn't start: its dataset was never uploaded. Nothing was charged and no run was used. "
                "Run the job cell again with a new RUN_NAME.")
    if state == "failed":
        cost = (f"It ran in booking {job['booking_id']}, which pays for the GPU time; no run was used." if job.get("booking_id")
                else f"{ran}{charged} was charged and one run used.")
        msg = f"Job {jid} failed. {cost}"
        if reason == "exited 0 without writing an output":
            msg += (" The trainer exited normally but saved nothing to out/, so there is no adapter. Check that the "
                    "dataset has rows in the format the lab sheet gives; the log above shows what the trainer saw.")
        elif reason == "OUT_OF_MEMORY":
            msg += " It ran out of GPU memory. Lower BATCH_SIZE (for example to half) and try again with a new RUN_NAME."
        elif reason.startswith("TIMEOUT"):
            msg += " It reached MAX_WALL_H before finishing. Raise MAX_WALL_H (at most 4) or lower EPOCHS."
        elif reason.startswith("exit "):
            msg += f" The trainer stopped with {reason.replace('exit', 'exit code')}; the last lines of the log above say why."
        elif reason:
            msg += f" Reason: {reason}. Read the last lines of the log above."
        elif outputs is not None and not outputs:
            msg += (" It wrote nothing to out/: the trainer stopped before saving an adapter (or exited without "
                    "saving one). The last lines of the log above say why; common causes are a malformed "
                    "dataset line, too large a batch_size for the GPU, or MAX_WALL_H too short.")
        else:
            msg += " Read the last lines of the log above for the error."
        return msg
    if state == "infra_error":
        why = f" ({reason})" if reason else ""
        return (f"Job {jid} stopped because of a problem on the cluster{why}, not in your job. No GPU time or run was "
                "charged. Submit it again with a new RUN_NAME; if it happens twice, tell your TA the job id.")
    if state == "cancelled":
        return f"Job {jid} was cancelled. You were charged only for the time it ran: {charged}."
    if state in ("released", "expired"):
        return (f"Job {jid} never started: the service couldn't hand it to the cluster in time. The reserved "
                "hours went back to your group and no run was used. Try again later; tell your TA if it repeats.")
    if state == "unknown":
        return (f"The service has lost track of job {jid} on the cluster. Don't submit it again yet: your TA can "
                "see what happened and will settle it. Tell them the job id.")
    if state == "forwarding":
        return f"Job {jid} is waiting to be handed to the cluster; the service retries for up to 10 minutes."
    return f"Job {jid} is {state}."


# ---------------------------------------------------------------- client

def _colab_secret(name: str) -> Optional[str]:
    try:
        from google.colab import userdata  # type: ignore
    except Exception:
        return None
    try:
        return userdata.get(name)
    except Exception:
        return None


def _booking_ref(booking: JobRef) -> str:
    if isinstance(booking, dict):
        return str(booking.get("booking_id") or booking.get("grant_id"))
    return str(booking)


def format_booking(b: Dict[str, Any]) -> str:
    """One paragraph on a booking: its window, state, time held and what happens next."""
    window = f"{b['window_start'][:16].replace('T', ' ')} – {b['window_end'][11:16]} UTC"
    state = b.get("state")
    lines = [f"Booking {b['booking_id']}: one L20, {window}, {state}."]
    if state == "booked":
        lines.append("Jobs can run from the window's start. Submit them with cm.submit(..., booking=BOOKING_ID).")
    elif state == "active":
        idle = b.get("idle_since")
        lines.append(f"Held {format_seconds(b.get('held_s', 0))} so far."
                     + (f" No job is running: it is reclaimed 30 min after {idle[11:16]} UTC unless one starts." if idle else " A job is running."))
    elif state in ("ended", "released", "reclaimed"):
        why = {"ended": "the window ended", "released": "it was released", "reclaimed": "no job ran for 30 min"}[state]
        lines.append(f"It ended because {why}. You were charged for {format_seconds(b.get('held_s', 0))} held and one run.")
    elif state == "cancelled":
        lines.append("It was released before it started, so nothing was charged and the run came back.")
    elif state == "infra_error":
        lines.append("The cluster couldn't reserve the GPU, so nothing was charged and the run came back. Ask your TA to book again.")
    for j in b.get("jobs") or []:
        lines.append(f"  {j['job_id']}  {j['state']:<10} {j['entrypoint']}")
    return "\n".join(lines)


def _ref(job: JobRef) -> str:
    if isinstance(job, dict):
        ref = job.get("job_id") or job.get("grant_id")
        if not ref:
            raise ValueError("this job dict has no job_id or grant_id")
        return str(ref)
    return str(job)


# ---------------------------------------------------------------- keys, routes and scrubbing (spec 09 §2, §3)

#: The ledger's student routes (spec 01 §3), the only ones this client calls. The ledger enforces the
#: real boundary; this list is defence in depth, so a bug or an AI-written path can't reach anything else.
_STUDENT_ROUTES = [(m, re.compile(p)) for m, p in (
    ("GET", r"/balance"), ("GET", r"/models"),
    ("GET", r"/model-requests"), ("POST", r"/model-requests"), ("POST", r"/model-requests/[^/]+/withdraw"),
    ("POST", r"/artifacts"),
    ("GET", r"/jobs"), ("POST", r"/jobs"), ("GET", r"/jobs/[^/]+"), ("GET", r"/jobs/[^/]+/logs"),
    ("POST", r"/jobs/[^/]+/cancel"), ("GET", r"/jobs/[^/]+/artifacts"),
    ("GET", r"/bookings"), ("GET", r"/bookings/[^/]+"), ("POST", r"/bookings/[^/]+/release"),
)]
_ADMIN_SEGMENT = re.compile(r"(^|/)admin(/|$)")


def student_route_allowed(method: str, path: str) -> bool:
    bare = path.split("?", 1)[0]
    if _ADMIN_SEGMENT.search(bare) or ".." in bare:
        return False
    return any(m == method and p.fullmatch(bare) for m, p in _STUDENT_ROUTES)


_SECRET_RE = re.compile(r"gk_[A-Za-z0-9_#\-]+|\b(?:os|st|ot|ss)_[A-Za-z0-9_\-]{8,}")
HIDDEN = "gk_…(hidden)"


def scrub(text: str, key: Optional[str] = None) -> str:
    """Hides group and personal keys (and staff, service or sign-in tokens) in anything shown to a person, a log or an AI client."""
    if not text:
        return text
    if key:
        text = text.replace(key, HIDDEN)
    return _SECRET_RE.sub(lambda m: HIDDEN if m.group(0).startswith("gk_") else m.group(0)[:3] + "…(hidden)", text)


def check_group_key(key: str) -> None:
    """Refuses anything but a group or personal key (both gk_), without ever repeating the value."""
    if key[:3] == "ss_":
        raise CmError("wrong_credential", "That is a sign-in token from the student page, not a key. cmjobs takes a key that "
                                          "starts with gk_: make a personal key on /console/student, or use your group's key.")
    if key[:3] in ("os_", "st_", "ot_"):
        raise CmError("wrong_credential", "That is a staff or service token, not a group key. cmjobs only takes your "
                                          "group's key, which starts with gk_. Staff tools are cmctl and the console.")
    if not key.startswith("gk_") or len(key) < 8 or any(c.isspace() for c in key):
        raise CmError("not_configured", "No group key. Set CM_GROUP_KEY (in Colab: the key icon → Secrets) to the key "
                                        "your TA gave your group, or run `python cmjobs.py key set` once; it starts with gk_.")


def group_of(key: str) -> str:
    """`gk_<group>_<secret>` → `<group>`; the secret part never contains `_`."""
    body = key[3:]
    return body.rsplit("_", 1)[0] if "_" in body else "?"


def config_dir() -> Optional[Path]:
    """Where `key set` keeps the key: CMJOBS_CONFIG_DIR, else %APPDATA%\\cmjobs or ~/.config/cmjobs."""
    override = os.environ.get("CMJOBS_CONFIG_DIR")
    if override:
        return Path(override)
    try:
        if os.name == "nt":
            base = os.environ.get("APPDATA")
            return Path(base) / "cmjobs" if base else None
        base = os.environ.get("XDG_CONFIG_HOME")
        return (Path(base) if base else Path.home() / ".config") / "cmjobs"
    except (RuntimeError, KeyError, OSError):
        return None


def key_file() -> Optional[Path]:
    d = config_dir()
    return d / "group-key" if d else None


def read_key_file() -> Optional[str]:
    f = key_file()
    try:
        return f.read_text(encoding="utf-8").strip() or None if f and f.is_file() else None
    except OSError:
        return None


def _restrict_windows(path: Path) -> Optional[str]:
    """Owner-only on Windows: drop inherited ACEs and grant the current user alone. Returns a warning or None."""
    import getpass
    import subprocess
    user = os.environ.get("USERNAME") or getpass.getuser()
    if os.environ.get("USERDOMAIN") and "\\" not in user:
        user = f"{os.environ['USERDOMAIN']}\\{user}"
    try:
        r = subprocess.run(["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:F"],
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return f"couldn't restrict {path} to your user ({e}); keep the file private"
    return None if r.returncode == 0 else f"icacls couldn't restrict {path} to your user (exit {r.returncode}); keep the file private"


def write_key_file(key: str) -> Tuple[Path, Optional[str]]:
    """Saves the key readable by this user only (POSIX 0600 in a 0700 folder; Windows icacls).
    The file is made private while still empty, then filled. Returns the path and any warning."""
    check_group_key(key)
    f = key_file()
    if f is None:
        raise CmError("not_configured", "There is no settings folder for the key on this machine; set CM_GROUP_KEY instead.")
    f.parent.mkdir(parents=True, exist_ok=True)
    warning = None
    if os.name != "nt":
        os.chmod(f.parent, 0o700)
    fd = os.open(f, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    os.close(fd)
    if os.name == "nt":
        warning = _restrict_windows(f)
    else:
        os.chmod(f, 0o600)
    with open(f, "w", encoding="utf-8") as fh:
        fh.write(key + "\n")
    return f, warning


def forget_key_file() -> Optional[Path]:
    f = key_file()
    if f and f.exists():
        f.unlink()
        return f
    return None


class Client:
    """The ledger's student routes, called with one group key.

    url:          the service, e.g. https://cm.example.edu (env CM_URL). `/ledger/v1` is added.
    key:          the group key gk_… (CM_GROUP_KEY, the Colab secret, or the file `python cmjobs.py key set` writes;
                  asked for with a hidden prompt in a notebook if none is set).
    objects_url:  laptop stack only: where this machine reaches the fake object store (env CM_OBJECTS_URL).
    """

    def __init__(self, url: Optional[str] = None, key: Optional[str] = None, *,
                 objects_url: Optional[str] = None, timeout_s: float = _TIMEOUT_S,
                 max_attempts: int = 5, out: Callable[[str], None] = print, prompt: bool = True):
        url = (url or os.environ.get("CM_URL") or _colab_secret("CM_URL") or "").strip().rstrip("/")
        if not url or "<" in url or not re.match(r"^https?://[^/]+", url):
            raise CmError("not_configured", "Set CM_URL to the compute service address from the lab sheet, "
                                            "e.g. CM_URL = 'https://cm.example.edu'.")
        self.base = url + "/ledger/v1"
        # Key sources, in order (spec 09 §3): argument, CM_GROUP_KEY, Colab secret, key file, hidden prompt.
        # Staff credentials (CM_OPERATOR_TOKEN, CM_LEDGER_TOKEN, the cmctl session) are never read.
        source = "argument" if key else ""
        if not key and (env := (os.environ.get("CM_GROUP_KEY") or "").strip()):
            key, source = env, "environment (CM_GROUP_KEY)"
        if not key and (colab := (_colab_secret("CM_GROUP_KEY") or "").strip()):
            key, source = colab, "Colab secret CM_GROUP_KEY"
        if not key:
            stored = read_key_file()
            if stored:
                key, source = stored, f"key file {key_file()}"
        key = (key or "").strip()
        interactive = "ipykernel" in sys.modules or (sys.stdin is not None and sys.stdin.isatty())
        if not key and interactive and prompt:
            import getpass
            key, source = getpass.getpass("Group key (gk_…): ").strip(), "prompt"
        check_group_key(key)
        self._key = key
        self.key_source = source
        self.group_id = group_of(key)
        self.objects_url = (objects_url or os.environ.get("CM_OBJECTS_URL") or "").rstrip("/") or None
        self.timeout_s = timeout_s
        self.max_attempts = max(1, max_attempts)
        self.out = out
        self._uploads: Dict[str, str] = {}
        self._ua = f"cmjobs/{__version__} python/{platform.python_version()}"
        self._sleep = time.sleep
        #: Called before every ledger request (the MCP server's own request budget).
        self.before_request: Optional[Callable[[], None]] = None
        #: When set, a 429 that asks for a longer wait than this is returned at once instead of waited out.
        self.rate_wait_cap_s: Optional[float] = None

    def scrub(self, text: str) -> str:
        """`text` with any group key, and this client's key in particular, hidden."""
        return scrub(text, self._key)

    def __repr__(self) -> str:  # never shows the key
        return f"cmjobs.Client({self.base!r})"

    # ---- HTTP

    def _call(self, method: str, path: str, body: Any = None, headers: Optional[Dict[str, str]] = None,
              retry: bool = False) -> Any:
        """One ledger call. Waits out the per-minute request limit; `retry` also retries outages,
        which is safe only for reads and for a submit that carries an Idempotency-Key."""
        if not student_route_allowed(method, path):
            raise CmError("forbidden_route", f"cmjobs only calls your group's student routes; {method} {path.split('?')[0]} isn't one of them.")
        url = self.base + path
        data = None if body is None else json.dumps(body).encode()
        h = {"authorization": f"Bearer {self._key}", "accept": "application/json", "user-agent": self._ua}
        if data is not None:
            h["content-type"] = "application/json"
        h.update(headers or {})
        delay = 2.0
        for attempt in range(1, self.max_attempts + 1):
            last = attempt == self.max_attempts
            if self.before_request:
                self.before_request()
            req = urllib.request.Request(url, data=data, method=method, headers=h)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout_s) as res:
                    raw = res.read()
                    return json.loads(raw) if raw else None
            except urllib.error.HTTPError as e:
                raw = e.read()
                rid = e.headers.get("x-request-id")
                try:
                    p = json.loads(raw) if raw else {}
                except ValueError:
                    p = {}
                if not isinstance(p, dict):
                    p = {}
                code = str(p.get("code") or ("internal_error" if e.code >= 500 else f"http_{e.code}"))
                # The per-key request limit says when to come back; the active-jobs limit doesn't, and waiting won't help.
                if code == "rate_limited" and "retry_after_s" in p and not last:
                    wanted = float(e.headers.get("retry-after") or p["retry_after_s"] or 1)
                    if self.rate_wait_cap_s is None or wanted <= self.rate_wait_cap_s:
                        wait = min(60.0, wanted)
                        self.out(f"(request limit reached; waiting {wait:.0f} s)")
                        self._sleep(wait)
                        continue
                if retry and e.code in (502, 503, 504) and not last:
                    self._sleep(delay)
                    delay *= 2
                    continue
                raise CmError(code, self.scrub(_friendly(code, e.code, p)), e.code, p, rid) from None
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                if retry and not last:
                    self._sleep(delay)
                    delay *= 2
                    continue
                reason = getattr(e, "reason", e)
                raise CmError("network_error", f"Couldn't reach the compute service at {self.base} ({reason}). "
                                               "Check your internet connection and CM_URL, then try again.") from None
        raise AssertionError("unreachable")

    def _object_url(self, url: str) -> str:
        """On the laptop stack, presigned URLs name the compose network's host; the signature covers the path only."""
        if not self.objects_url:
            return url
        u = urllib.parse.urlsplit(url)
        return self.objects_url + urllib.parse.urlunsplit(("", "", u.path, u.query, ""))

    # ---- reads

    def balance(self) -> Dict[str, Any]:
        """`{balances: [{card_class, available_s, reserved_s, used_s, granted_s}], runs_left, runs}`."""
        return self._call("GET", "/balance", retry=True)

    # ---- the model menu (decision D11)

    def models(self) -> List[Dict[str, Any]]:
        """The preloaded base models: `[{model_id, entrypoints, note}]`. A job's `base_model` must be one of them."""
        return self._call("GET", "/models", retry=True)["items"]

    def request_model(self, model_id: str, entrypoint: str, reason: str) -> Dict[str, Any]:
        """Ask your teacher to preload a model (a Hugging Face id, owner/name) for a recipe.

        `reason` says what it is for in your project (10–1000 characters). The answer comes within
        2 days (`respond_by`); see it with `model_requests()`. Once approved, every group can use it.
        """
        return self._call("POST", "/model-requests", {"model_id": model_id, "entrypoint": entrypoint, "reason": reason})

    def model_requests(self) -> List[Dict[str, Any]]:
        """Your group's model requests and their answers, newest first."""
        return self._call("GET", "/model-requests", retry=True)["items"]

    def withdraw_model_request(self, request_id: str) -> Dict[str, Any]:
        return self._call("POST", f"/model-requests/{urllib.parse.quote(request_id, safe='')}/withdraw", {})

    def jobs(self, limit: int = 20) -> List[Dict[str, Any]]:
        """Your group's jobs, newest first."""
        return self._call("GET", f"/jobs?limit={int(limit)}", retry=True)["items"]

    def job(self, job: JobRef) -> Dict[str, Any]:
        """One job by `job_…` or `gr_…` id: `{job_id, grant_id, state, reserved_s, charged_s, wall_s, …}`."""
        return self._call("GET", f"/jobs/{urllib.parse.quote(_ref(job), safe='')}", retry=True)

    def logs(self, job: JobRef, since: int = 0) -> Dict[str, Any]:
        """One page (≤ 64 KiB) of the log from byte `since`: `{text, since, next, complete, truncated}`."""
        return self._call("GET", f"/jobs/{urllib.parse.quote(self._job_id(job), safe='')}/logs?since={int(since)}", retry=True)

    def outputs(self, job: JobRef) -> List[Dict[str, Any]]:
        """What the job wrote to out/: `[{path, sha256, bytes, get_url, …}]`, links valid for 1 h."""
        return self._call("GET", f"/jobs/{urllib.parse.quote(self._job_id(job), safe='')}/artifacts", retry=True)["items"]

    def _job_id(self, job: JobRef) -> str:
        if isinstance(job, dict) and job.get("job_id"):
            return str(job["job_id"])
        ref = _ref(job)
        if ref.startswith("gr_"):
            jid = self.job(ref).get("job_id")
            if not jid:
                raise CmError("not_started", "This job hasn't reached the cluster yet, so it has no log or outputs.")
            return str(jid)
        return ref

    # ---- writes

    def upload(self, path: Union[str, os.PathLike], name: Optional[str] = None) -> str:
        """Uploads a dataset file and returns its artifact id (`ar_…`) for `submit(inputs=[...])`.
        The same file uploaded twice by this client returns the first id."""
        p = Path(path)
        if not p.is_file():
            raise CmError("file_not_found", f"There is no file {str(p)!r}. Check DATASET (in Colab, upload it in the Files panel).")
        size = p.stat().st_size
        if size == 0:
            raise CmError("invalid_request", f"{p.name} is empty.")
        if size > MAX_UPLOAD_BYTES:
            raise CmError("invalid_request", f"{p.name} is {size / 1e9:.1f} GB; uploads are limited to 2 GB.")
        sha = hashlib.sha256()
        with p.open("rb") as f:
            for chunk in iter(lambda: f.read(_CHUNK), b""):
                sha.update(chunk)
        digest = sha.hexdigest()
        if digest in self._uploads:
            return self._uploads[digest]
        safe = (_NAME_OK.sub("_", name or p.name) or "dataset")[:128]
        art = self._call("POST", "/artifacts", {"name": safe, "sha256": digest, "bytes": size})
        headers = {k: v for k, v in art["put_headers"].items()}
        headers.setdefault("content-type", "application/octet-stream")
        with p.open("rb") as f:
            req = urllib.request.Request(self._object_url(art["put_url"]), data=f, method="PUT", headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=max(self.timeout_s, 600)) as res:
                    res.read()
            except urllib.error.HTTPError as e:
                text = e.read()[:300].decode("utf-8", "replace")
                raise CmError("upload_failed", f"The file store refused the upload of {p.name} (HTTP {e.code}). "
                                               f"If the file changed while uploading, run the cell again. ({text})", e.code) from None
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                raise CmError("upload_failed", f"The upload of {p.name} was interrupted ({getattr(e, 'reason', e)}). "
                                               "Run the cell again.") from None
        self._uploads[digest] = art["artifact_id"]
        return art["artifact_id"]

    def submit(self, entrypoint: str, params: Dict[str, Any], inputs: Optional[List[str]] = None, *,
               card_class: Optional[str] = None, max_wall_s: int = 3600, gres: Optional[str] = None,
               idempotency_key: Optional[str] = None, booking: Optional[JobRef] = None) -> Dict[str, Any]:
        """Reserves `max_wall_s` of GPU time and starts a job. Returns `{job_id, grant_id, reserved_s, state, replay}`.

        With `booking` (a `bk_…` id or a booking dict), the job runs on your group's booked L20 instead:
        it reserves nothing and uses no run, because the booking pays for the time it holds the GPU.

        Submitting again with the same `idempotency_key` and the same settings returns the first job
        (`replay: True`) instead of starting and charging a second one. Without a key, one is made for
        this call, so retries after a dropped connection are still safe."""
        key = idempotency_key or f"cmjobs-{uuid.uuid4().hex}"
        if not re.match(r"^[A-Za-z0-9_.:-]{8,128}$", key):
            raise CmError("invalid_request", "The idempotency key (run name) must be 8–128 characters of letters, "
                                             f"digits and _ . : - (got {key!r}).")
        body: Dict[str, Any] = {"entrypoint": entrypoint, "card_class": card_class or ("l20" if booking else "a16"),
                                "params": params, "inputs": list(inputs or []), "max_wall_s": int(max_wall_s)}
        if booking:
            body["booking"] = booking.get("booking_id") if isinstance(booking, dict) else str(booking)
        else:
            body["gres"] = gres or "shard:1"
        return self._call("POST", "/jobs", body, {"idempotency-key": key}, retry=True)

    # ---- Tier 3 bookings: a whole L20 for a window, booked by your TA

    def bookings(self) -> List[Dict[str, Any]]:
        """Your group's bookings, newest window first: `[{booking_id, state, window_start, window_end, held_s, jobs, …}]`."""
        return self._call("GET", "/bookings", retry=True)["items"]

    def booking(self, booking: JobRef) -> Dict[str, Any]:
        return self._call("GET", f"/bookings/{urllib.parse.quote(_booking_ref(booking), safe='')}", retry=True)

    def wait_for_booking(self, booking: JobRef, *, poll_s: float = 15, timeout_s: Optional[float] = None) -> Dict[str, Any]:
        """Waits until the booking's window has opened and its GPU is reserved (or it ended). Returns the booking.
        Stopping it (the notebook's stop button, Ctrl-C) changes nothing on the cluster."""
        ref = _booking_ref(booking)
        start = time.monotonic()
        last: Optional[str] = None
        b: Dict[str, Any] = booking if isinstance(booking, dict) else {"booking_id": ref, "state": "booked"}
        try:
            while True:
                b = self.booking(ref)
                if b["state"] != last:
                    when = f", opens {b['window_start'][11:16]} UTC" if b["state"] == "booked" else ""
                    self.out(f"[{time.strftime('%H:%M:%S')}] booking {ref} is {b['state']}{when}")
                    last = b["state"]
                if b["state"] != "booked" or (timeout_s is not None and time.monotonic() - start > timeout_s):
                    return b
                self._sleep(poll_s)
        except KeyboardInterrupt:
            self.out(f"Stopped waiting. Run cm.wait_for_booking({ref!r}) again before the window opens.")
            return b

    def release_booking(self, booking: JobRef, reason: Optional[str] = None) -> Dict[str, Any]:
        """Gives the GPU back early. Before the window it is free; once it opened, you pay for the time held so far.
        Jobs still running in it are cancelled."""
        body = {"reason": reason} if reason else {}
        return self._call("POST", f"/bookings/{urllib.parse.quote(_booking_ref(booking), safe='')}/release", body)

    def cancel(self, job: JobRef, reason: Optional[str] = None) -> Dict[str, Any]:
        """Cancels the job. Before it starts, nothing is charged; once running, the time used is."""
        body = {"reason": reason} if reason else {}
        return self._call("POST", f"/jobs/{urllib.parse.quote(self._job_id(job), safe='')}/cancel", body)

    # ---- helpers

    def follow(self, job: JobRef, *, poll_s: float = 10, timeout_s: Optional[float] = None,
               show_logs: bool = True) -> Dict[str, Any]:
        """Prints each state change and the log as it grows, until the job ends. Returns the final job.
        Stopping it (the notebook's stop button, Ctrl-C, or `timeout_s`) leaves the job running."""
        ref = _ref(job)
        start = time.monotonic()
        last_state, since, warned_unknown = None, 0, False
        j: Dict[str, Any] = dict(job) if isinstance(job, dict) else {"job_id" if ref.startswith("job_") else "grant_id": ref}
        try:
            while True:
                j = self.job(ref)
                state = j.get("state")
                if state != last_state:
                    self.out(f"[{time.strftime('%H:%M:%S')}] job {_ref(j)} is {state}")
                    last_state = state
                if state == "unknown" and not warned_unknown:
                    self.out(explain_job(j))
                    warned_unknown = True
                if show_logs and j.get("job_id") and state not in ("forwarding", "queued"):
                    since = self._print_logs(j["job_id"], since, final=state in FINAL_STATES)
                if state in FINAL_STATES:
                    return self._settled(ref, j)
                if timeout_s is not None and time.monotonic() - start > timeout_s:
                    self.out(f"Stopped watching after {format_seconds(int(timeout_s))}; job {_ref(j)} is still {state}. "
                             f"Run cm.follow({_ref(j)!r}) to keep watching.")
                    return j
                self._sleep(poll_s)
        except KeyboardInterrupt:
            self.out(f"Stopped watching. The job keeps running: cm.follow({_ref(j)!r}) to watch again, "
                     f"cm.cancel({_ref(j)!r}) to stop it.")
            return j

    def _settled(self, ref: str, j: Dict[str, Any], wait_s: float = 30) -> Dict[str, Any]:
        """The job is over on the cluster; its charge lands in the ledger a few seconds later."""
        deadline = time.monotonic() + wait_s
        while j.get("charged_s") is None and j.get("state") not in ("released", "expired") and time.monotonic() < deadline:
            self._sleep(2)
            j = self.job(ref)
        return j

    def _print_logs(self, job_id: str, since: int, final: bool) -> int:
        """Prints the log from `since` and returns the new offset. A final job's last lines may still be
        on their way from the cluster, so then it reads until `complete` (or three empty pages)."""
        empty = 0
        while True:
            page = self.logs(job_id, since)
            text = page.get("text") or ""
            if text:
                self.out(text[:-1] if text.endswith("\n") else text)
            moved = page["next"] > since
            since = page["next"]
            if page.get("complete"):
                if page.get("truncated"):
                    self.out("(the log was cut at 10 MiB)")
                return since
            if moved:
                continue
            if not final:
                return since
            empty += 1
            if empty >= 3:
                return since
            self._sleep(2)

    def download(self, job: JobRef, dest: Union[str, os.PathLike] = "outputs") -> List[Dict[str, Any]]:
        """Saves everything the job wrote to out/ under `dest`, checking each file's SHA-256.
        Returns `[{path, local_path, sha256, bytes}]`."""
        root = Path(dest).resolve()
        saved = []
        for item in self.outputs(job):
            parts = item["path"].split("/")
            if not all(_SEGMENT.match(s) and s not in (".", "..") for s in parts):
                raise DownloadError("bad_path", f"Refused an output with an unsafe path: {item['path']!r}.")
            target = root.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            part = target.with_name(target.name + ".part")
            sha = hashlib.sha256()
            n = 0
            req = urllib.request.Request(self._object_url(item["get_url"]), headers={"user-agent": self._ua})
            try:
                with urllib.request.urlopen(req, timeout=max(self.timeout_s, 600)) as res, part.open("wb") as f:
                    for chunk in iter(lambda: res.read(_CHUNK), b""):
                        sha.update(chunk)
                        n += len(chunk)
                        f.write(chunk)
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                part.unlink(missing_ok=True)
                raise DownloadError("download_failed", f"Downloading {item['path']} failed ({getattr(e, 'reason', e)}). "
                                                       "Run cm.download again; the links are refreshed each time.") from None
            if sha.hexdigest() != item["sha256"] or n != item["bytes"]:
                part.unlink()
                raise DownloadError("checksum_mismatch", f"{item['path']} arrived damaged ({n} bytes, SHA-256 "
                                                         f"{sha.hexdigest()[:12]}… instead of {item['sha256'][:12]}…). "
                                                         "Run cm.download again.")
            os.replace(part, target)
            saved.append({"path": item["path"], "local_path": str(target), "sha256": item["sha256"], "bytes": n})
        return saved


# ---------------------------------------------------------------- the student command layer (spec 09 §4)
#
# One table drives both surfaces: `python cmjobs.py <name>` (argparse) and `cmjobs_mcp.py` (tools/list).
# `kind` is read | write | spend. `spend` commands reserve or end paid GPU time, so both surfaces show a
# preview built here from a fresh read, and a person confirms it (the CLI asks to type an id back; the MCP
# server asks through elicitation, or refuses).

Args = Dict[str, Any]
BOTH = frozenset({"cli", "mcp"})
CLI = frozenset({"cli"})
MCP = frozenset({"mcp"})
#: States in which a job holds one of the group's two running-job places.
ACTIVE_STATES = frozenset({"forwarding", "queued", "submitted", "running"})


@dataclass
class Arg:
    name: str
    type: str                                    # string | integer | boolean | object | array
    help: str
    required: bool = False                       # required in MCP, and in the CLI unless cli_optional
    positional: bool = False                     # CLI positional argument
    default: Any = None
    enum: Optional[List[str]] = None
    flag: Optional[str] = None                   # CLI flag; default --<name-with-dashes>
    parse: Optional[Callable[[str], Any]] = None  # CLI text → value
    surfaces: frozenset = BOTH
    minimum: Optional[int] = None
    maximum: Optional[int] = None
    path: Optional[str] = None                   # "file" | "dir": the MCP server keeps it inside --root
    cli_optional: bool = False


@dataclass
class Preview:
    """What a spend command will do. `refusal` set: the ledger would refuse it, so nobody is asked."""
    text: str
    target: str = ""                             # what the CLI asks the student to type back
    refusal: Optional[CmError] = None
    spend_s: int = 0                             # GPU seconds it reserves (0 in a booking)


@dataclass
class StudentCommand:
    name: str                                    # CLI command
    tool: Optional[str]                          # MCP tool, cmjobs_…
    summary: str
    kind: str                                    # read | write | spend
    args: List[Arg]
    run: Callable[[Client, Args], Any]
    format: Callable[[Any], str]
    untrusted: bool = False                      # output can hold text written by students or jobs
    surfaces: frozenset = BOTH
    preview: Optional[Callable[[Client, Args], Preview]] = None
    cli_normalize: Optional[Callable[[Args], Args]] = None
    cli_command: Optional[Callable[[Args], str]] = None   # the same action as a CLI line (MCP refusals)
    exit_code: Optional[Callable[[Any], int]] = None
    note: str = ""                               # extra sentence for the MCP description
    examples: List[str] = field(default_factory=list)


def parse_duration(text: str) -> int:
    """`3600`, `90m`, `2h`, `1h30m`, `45s` → seconds."""
    import argparse
    t = str(text).strip().lower().replace(" ", "")
    if t.isdigit():
        return int(t)
    m = re.fullmatch(r"(?:(\d+(?:\.\d+)?)h)?(?:(\d+)m(?:in)?)?(?:(\d+)s)?", t)
    if not t or not m or not any(m.groups()):
        raise argparse.ArgumentTypeError(f"{text!r} isn't a duration; use for example 3600, 90m, 2h or 1h30m")
    h, mi, s = m.groups()
    return int(float(h or 0) * 3600) + int(mi or 0) * 60 + int(s or 0)


def parse_param(text: str) -> Tuple[str, Any]:
    """`epochs=2` → ("epochs", 2); a value that isn't JSON stays a string (`base_model=Qwen/Qwen2.5-3B`)."""
    import argparse
    if "=" not in text or not text.split("=", 1)[0].strip():
        raise argparse.ArgumentTypeError(f"{text!r} should look like name=value, e.g. epochs=2")
    k, v = text.split("=", 1)
    try:
        return k.strip(), json.loads(v)
    except ValueError:
        return k.strip(), v


def _table(rows: List[List[str]]) -> str:
    widths = [max(len(str(r[i])) for r in rows) for i in range(len(rows[0]))]
    return "\n".join("  ".join(str(c).ljust(widths[i]) for i, c in enumerate(r)).rstrip() for r in rows)


def _q(s: Any) -> str:
    import shlex
    return shlex.quote(str(s))


def _when(ts: Optional[str]) -> str:
    return ts[:16].replace("T", " ") if ts else "-"


def _refuse(code: str, status: int, **p: Any) -> CmError:
    return CmError(code, _friendly(code, status, p), status, p)


# ---- read commands

def _whoami(c: Client, a: Args) -> Dict[str, Any]:
    return {"group_id": c.group_id, "url": c.base[: -len("/ledger/v1")], "key_source": c.key_source}


def _fmt_model_requests(reqs: List[Dict[str, Any]]) -> str:
    return "\n".join(f"{x['request_id']}  {x['status']:<9} {x['model_id']} ({x['entrypoint']})"
                     + (f": {x['decision_reason']}" if x.get("decision_reason") else f", answer by {x['respond_by'][:10]}")
                     for x in reqs) or "No model requests yet."


def _fmt_jobs(items: List[Dict[str, Any]]) -> str:
    if not items:
        return "No jobs yet."
    rows = [["JOB", "STATE", "CARD", "RESERVED", "CHARGED", "SUBMITTED (UTC)"]]
    for j in items:
        rows.append([str(j.get("job_id") or j.get("grant_id")), str(j.get("state")), str(j.get("card_class") or "-"),
                     _hours(j.get("reserved_s")) if j.get("reserved_s") is not None else "-",
                     _hours(j.get("charged_s")) if j.get("charged_s") is not None else "-", _when(j.get("submitted_at"))])
    return _table(rows)


def _job(c: Client, a: Args) -> Dict[str, Any]:
    j = c.job(a["job_id"])
    outputs = None
    if j.get("state") == "failed" and j.get("job_id"):
        try:
            outputs = c.outputs(j)
        except CmError:
            outputs = None
    return {**j, "explanation": explain_job(j, outputs)}


def _fmt_job(j: Dict[str, Any]) -> str:
    keys = ("job_id", "grant_id", "state", "card_class", "booking_id", "reserved_s", "charged_s", "wall_s", "submitted_at", "reason")
    lines = [f"{k:<13}{j[k]}" for k in keys if j.get(k) is not None]
    return "\n".join(lines + ["", j.get("explanation", "")]).strip()


def _logs(c: Client, a: Args) -> Dict[str, Any]:
    """Three modes: --all (CLI: the whole log), since=N (one page from byte N), or neither (MCP: the tail)."""
    jid = c._job_id(a["job_id"])
    max_b = int(a.get("max_bytes") or 0) or None

    def page(since: int) -> Dict[str, Any]:
        p = c.logs(jid, since)
        return {"text": p.get("text") or "", "next": int(p.get("next", since)), "complete": bool(p.get("complete")),
                "truncated": bool(p.get("truncated"))}

    if a.get("all"):
        since, parts = 0, []
        while True:
            p = page(since)
            parts.append(p["text"])
            moved, since = p["next"] > since, p["next"]
            if p["complete"] or not moved:
                return {"job_id": jid, "text": "".join(parts), "since": 0, "next": since, "complete": p["complete"], "truncated": p["truncated"]}
    if a.get("since") is not None:
        start = int(a["since"])
        p = page(start)
        r = {"job_id": jid, "since": start, **p}
        raw = r["text"].encode()
        if max_b and len(raw) > max_b:
            cut = raw[:max_b]
            r.update(text=cut.decode("utf-8", "ignore"), next=start + len(cut), complete=False)
        return r
    since, parts, done, trunc = 0, [], False, False
    for _ in range(4):  # at most 4 pages (256 KiB) per call, to stay well inside the request budget
        p = page(since)
        parts.append(p["text"])
        moved, since, done, trunc = p["next"] > since, p["next"], p["complete"], p["truncated"]
        if done or not moved:
            break
    raw = "".join(parts).encode()
    keep = max_b or 16384
    omitted = max(0, len(raw) - keep)
    return {"job_id": jid, "text": raw[omitted:].decode("utf-8", "ignore"), "since": omitted, "next": since,
            "complete": done, "truncated": trunc, "omitted_before": omitted}


def _fmt_logs(r: Dict[str, Any]) -> str:
    text = r["text"][:-1] if r["text"].endswith("\n") else r["text"]
    notes = []
    if r.get("omitted_before"):
        notes.append(f"(the first {r['omitted_before']} bytes are not shown)")
    if r.get("truncated"):
        notes.append("(the log was cut at 10 MiB)")
    if not r.get("complete"):
        notes.append(f"(more may follow: logs {r['job_id']} --since {r['next']})")
    return "\n".join([text or "(no log text yet)"] + notes)


def _follow(c: Client, a: Args) -> Dict[str, Any]:
    return c.follow(a["job_id"])


def _wait(c: Client, a: Args) -> Dict[str, Any]:
    """Bounded follow for an AI client: returns when the state changes, the job ends, or after timeout_s (≤ 120)."""
    timeout = max(10, min(120, int(a.get("timeout_s") or 60)))
    first = c.job(a["job_id"])
    j, waited = first, 0
    while j.get("state") not in FINAL_STATES and waited < timeout:
        step = min(10, timeout - waited)
        c._sleep(step)
        waited += step
        j = c.job(a["job_id"])
        if j.get("state") != first.get("state"):
            break
    return {**j, "changed": j.get("state") != first.get("state"), "waited_s": waited, "explanation": explain_job(j)}


def _outputs(c: Client, a: Args) -> List[Dict[str, Any]]:
    # The presigned links work for anyone who holds them for an hour, so they are never shown; `download` uses them.
    return [{k: v for k, v in o.items() if k != "get_url"} for o in c.outputs(a["job_id"])]


def _fmt_outputs(items: List[Dict[str, Any]]) -> str:
    if not items:
        return "The job wrote nothing to out/ (yet)."
    return _table([["PATH", "BYTES", "SHA-256"]] + [[o["path"], str(o["bytes"]), o["sha256"][:16] + "…"] for o in items])


def _fmt_bookings(items: List[Dict[str, Any]]) -> str:
    return "\n\n".join(format_booking(b) for b in items) or "No bookings. Your TA books an L20 for the group."


# ---- write commands

def _upload(c: Client, a: Args) -> Dict[str, Any]:
    p = Path(a["path"])
    ar = c.upload(p, a.get("name"))
    return {"artifact_id": ar, "path": str(p), "bytes": p.stat().st_size}


def _download(c: Client, a: Args) -> List[Dict[str, Any]]:
    return c.download(a["job_id"], a.get("dest") or "outputs")


def _fmt_download(files: List[Dict[str, Any]]) -> str:
    if not files:
        return "The job wrote nothing to out/, so nothing was downloaded."
    return f"Saved {len(files)} file(s), each checked against its SHA-256:\n" + "\n".join(f"  {f['local_path']}  ({f['bytes']} bytes)" for f in files)


# ---- spend commands

def _run_name() -> str:
    return f"cli-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:4]}"


def _submit_normalize(a: Args) -> Args:
    params: Dict[str, Any] = {}
    if a.get("params_file"):
        try:
            loaded = json.loads(Path(a["params_file"]).read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise CmError("invalid_request", f"Couldn't read the settings file {a['params_file']}: {e}.") from None
        if not isinstance(loaded, dict):
            raise CmError("invalid_request", f"{a['params_file']} should hold a JSON object such as {{\"epochs\": 2}}.")
        params.update(loaded)
    for k, v in a.get("param") or []:
        params[k] = v
    out = {k: v for k, v in a.items() if k not in ("param", "params_file")}
    out["params"] = params
    out["run_name"] = a.get("run_name") or _run_name()
    return out


def _preview_submit(c: Client, a: Args) -> Preview:
    ep, wall, run = a["entrypoint"], int(a.get("max_wall_s") or 3600), a["run_name"]
    extra = ""
    if a.get("files"):
        extra += " Uploads " + ", ".join(Path(f).name for f in a["files"]) + " first."
    if a.get("inputs"):
        extra += " Inputs: " + ", ".join(a["inputs"]) + "."
    tail = (f" Settings: {json.dumps(a.get('params') or {}, sort_keys=True)}. Run name: {run} (the same run name and "
            "settings give back the first job instead of charging again).")
    if a.get("booking"):
        b = c.booking(a["booking"])
        st = b.get("state")
        if st == "booked":
            return Preview("", run, _refuse("invalid_state", 409, booking_state="booked", detail=f"it opens {_when(b.get('window_start'))} UTC"))
        if st != "active":
            return Preview("", run, _refuse("invalid_state", 409, booking_state=st, detail=f"it is {st}"))
        return Preview(f"Submit {ep} in booking {b['booking_id']} (one L20, until {str(b.get('window_end'))[11:16]} UTC) for at most "
                       f"{format_seconds(wall)}. It reserves nothing and uses no run: the booking pays for the time it holds the GPU.{extra}{tail}", run)
    card = a.get("card_class") or "a16"
    bal = c.balance()
    row = next((x for x in bal.get("balances", []) if x.get("card_class") == card), None)
    avail = int(row["available_s"]) if row else 0
    if avail < wall:
        return Preview("", run, _refuse("insufficient_balance", 402, requested_s=wall, available_s=avail))
    runs_left = bal.get("runs_left")
    if isinstance(runs_left, int) and runs_left < 1:
        return Preview("", run, _refuse("runs_exhausted", 403))
    # A personal key (Q9b): the ledger checks the student's own limits after the group's, so this does too.
    st = bal.get("student") or {}
    mine = next((x for x in st.get("hours") or [] if x.get("card_class") == card and x.get("cap_s") is not None), None)
    if mine and int(mine.get("usable_now_s") or 0) < wall:
        return Preview("", run, _refuse("insufficient_balance", 402, requested_s=wall, available_s=int(mine.get("left_s") or 0),
                                        scope="student", card_class=card))
    st_runs = st.get("runs") or {}
    if st_runs.get("cap") is not None and isinstance(st_runs.get("usable_now"), int) and st_runs["usable_now"] < 1:
        return Preview("", run, _refuse("runs_exhausted", 403, scope="student", runs_cap=st_runs["cap"]))
    active = [j for j in c.jobs(20) if j.get("state") in ACTIVE_STATES and not j.get("booking_id")]
    if len(active) >= 2:
        ids = ", ".join(str(j.get("job_id") or j.get("grant_id")) for j in active[:2])
        return Preview("", run, CmError("rate_limited", f"Your group already has 2 jobs queued or running ({ids}), the most it may run "
                                                        "at once. Wait for one to finish, or cancel one (python cmjobs.py cancel JOB_ID).", 429))
    runs = f", uses 1 run ({runs_left} → {runs_left - 1} left)" if isinstance(runs_left, int) else ", uses 1 run"
    if st_runs.get("cap") is not None and isinstance(st_runs.get("usable_now"), int):
        runs += f" (your runs limit: {st_runs['usable_now']} → {st_runs['usable_now'] - 1} left)"
    if mine:
        left = int(mine.get("left_s") or 0)
        held = f"{format_seconds(wall)} (your limit: {_dh(left)} → {_dh(left - wall)} left; group {_dh(avail)} → {_dh(avail - wall)})"
    else:
        held = f"{format_seconds(wall)} ({format_seconds(avail)} → {format_seconds(avail - wall)} available)"
    return Preview(f"Submit {ep} on {card}: reserves up to {held}{runs}. Unused time comes back when the job "
                   f"ends.{extra}{tail}", run, None, wall)


def _submit(c: Client, a: Args) -> Dict[str, Any]:
    inputs = list(a.get("inputs") or [])
    for f in a.get("files") or []:
        inputs.append(c.upload(f))
    r = c.submit(a["entrypoint"], a.get("params") or {}, inputs, card_class=a.get("card_class"),
                 max_wall_s=int(a.get("max_wall_s") or 3600), idempotency_key=a["run_name"], booking=a.get("booking"))
    return {**r, "run_name": a["run_name"], "inputs": inputs}


def _fmt_submit(r: Dict[str, Any]) -> str:
    ref = r.get("job_id") or r.get("grant_id")
    first = (f"Job {ref} is {r.get('state')} (already submitted with this run name; nothing new was charged)." if r.get("replay")
             else f"Job {ref} is {r.get('state')}; it reserved {_hours(r.get('reserved_s'))}.")
    if r.get("state") == "forwarding":
        first += " The service is handing it to the cluster and retries for up to 10 minutes."
    return f"{first}\nRun name: {r['run_name']}\nFollow it: python cmjobs.py follow {ref}"


def _cli_submit(a: Args) -> str:
    parts = ["python", "cmjobs.py", "submit", _q(a["entrypoint"])]
    for k, v in sorted((a.get("params") or {}).items()):
        parts += ["--param", _q(f"{k}={v if isinstance(v, str) else json.dumps(v)}")]
    for i in a.get("inputs") or []:
        parts += ["--input", _q(i)]
    if a.get("card_class"):
        parts += ["--card", _q(a["card_class"])]
    parts += ["--max-wall", str(int(a.get("max_wall_s") or 3600)), "--run-name", _q(a["run_name"])]
    if a.get("booking"):
        parts += ["--booking", _q(a["booking"])]
    return " ".join(parts)


def _preview_cancel(c: Client, a: Args) -> Preview:
    j = c.job(a["job_id"])
    st, jid = j.get("state"), j.get("job_id") or j.get("grant_id")
    target = str(a["job_id"])
    if st in FINAL_STATES:
        return Preview("", target, _refuse("invalid_state", 409, detail=f"job {jid} is already {st}"))
    if j.get("booking_id"):
        cost = f"It runs in booking {j['booking_id']}; the booking keeps charging for the GPU until it ends or is released."
    elif st in ("forwarding", "queued"):
        cost = "It hasn't started on the cluster, so this is free: the reserved time and the run come back."
    else:
        ran = f" for {format_seconds(j['wall_s'])}" if j.get("wall_s") else ""
        cost = f"It has been {st}{ran}: the time it has used stays charged, and the rest of the reserved time comes back."
    return Preview(f"Cancel job {jid} ({j.get('card_class') or '?'}, {st}). {cost}", target)


def _cancel(c: Client, a: Args) -> Dict[str, Any]:
    return c.cancel(a["job_id"], a.get("reason"))


def _fmt_cancel(r: Dict[str, Any]) -> str:
    jid = r.get("job_id") or r.get("grant_id")
    if r.get("cancel_requested"):
        return f"Cancel requested: the cluster is stopping job {jid}; the time it used is charged. Check it with: python cmjobs.py job {jid}"
    return f"Job {jid} is {r.get('state')}." + (" Nothing was charged and the run came back." if r.get("state") == "cancelled" else "")


def _cli_simple(verb: str, ident: str) -> Callable[[Args], str]:
    def build(a: Args) -> str:
        line = f"python cmjobs.py {verb} {_q(a[ident])}"
        return line + (f" --reason {_q(a['reason'])}" if a.get("reason") else "")
    return build


def _preview_release(c: Client, a: Args) -> Preview:
    b = c.booking(a["booking_id"])
    st, bid = b.get("state"), b.get("booking_id")
    target = str(a["booking_id"])
    window = f"one L20, {_when(b.get('window_start'))} – {str(b.get('window_end'))[11:16]} UTC"
    if st == "booked":
        return Preview(f"Release booking {bid} ({window}). It hasn't opened, so this is free and the run comes back.", target)
    if st == "active":
        running = [j["job_id"] for j in b.get("jobs") or [] if j.get("state") in ACTIVE_STATES]
        jobs = f" Jobs still running in it are cancelled: {', '.join(running)}." if running else ""
        return Preview(f"Release booking {bid} ({window}). It has held the GPU for {format_seconds(b.get('held_s') or 0)}, which stays "
                       f"charged, and the charge stops now.{jobs}", target)
    return Preview("", target, _refuse("invalid_state", 409, booking_state=st, detail=f"booking {bid} is already {st}"))


STUDENT_COMMANDS: List[StudentCommand] = [
    StudentCommand("whoami", "cmjobs_whoami", "Your group, the service address and where the key came from (never the key)", "read", [],
                   _whoami, lambda r: f"Group {r['group_id']} at {r['url']}; key from {r['key_source']}."),
    StudentCommand("balance", "cmjobs_balance", "Campus GPU hours, cloud budget (HK$) and runs left", "read", [],
                   lambda c, a: c.balance(), format_balance),
    StudentCommand("models", "cmjobs_models", "The preloaded base models a job may use", "read", [],
                   lambda c, a: c.models(), format_models),
    StudentCommand("model-requests", "cmjobs_model_requests", "Your group's model requests and their answers", "read", [],
                   lambda c, a: c.model_requests(), _fmt_model_requests, untrusted=True),
    StudentCommand("request-model", "cmjobs_model_request", "Ask your teacher to preload another model (answer within 2 days)", "write", [
        Arg("model_id", "string", "Hugging Face id, owner/name", required=True, positional=True),
        Arg("entrypoint", "string", "recipe: lora-sft, qlora-sft or whisper-ft", required=True, flag="--for"),
        Arg("reason", "string", "what it is for in your project (10–1000 characters)", required=True)],
        lambda c, a: c.request_model(a["model_id"], a["entrypoint"], a["reason"]),
        lambda m: f"Asked for {m['model_id']} ({m['entrypoint']}) as {m['request_id']}; the answer comes by {m['respond_by'][:16].replace('T', ' ')} UTC."),
    StudentCommand("withdraw-model-request", "cmjobs_model_request_withdraw", "Withdraw one of your group's open model requests", "write", [
        Arg("request_id", "string", "the request id, mr_…", required=True, positional=True)],
        lambda c, a: c.withdraw_model_request(a["request_id"]),
        lambda r: f"Model request {r.get('request_id')} is {r.get('status')}."),
    StudentCommand("jobs", "cmjobs_jobs_list", "Your group's jobs, newest first", "read", [
        Arg("limit", "integer", "how many (1–200)", default=20, minimum=1, maximum=200)],
        lambda c, a: c.jobs(int(a.get("limit") or 20)), _fmt_jobs, untrusted=True),
    StudentCommand("job", "cmjobs_job_get", "One job, with a plain explanation of how it ended and what it cost", "read", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True)],
        _job, _fmt_job, untrusted=True),
    StudentCommand("logs", "cmjobs_job_logs", "A job's log (scrubbed by the service)", "read", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True),
        Arg("since", "integer", "byte offset to read one page from; leave out for the last part of the log", minimum=0),
        Arg("max_bytes", "integer", "at most this many bytes of text (default 16384)", minimum=256, maximum=65536, surfaces=MCP),
        Arg("all", "boolean", "print the whole log", surfaces=CLI)],
        _logs, _fmt_logs, untrusted=True,
        cli_normalize=lambda a: {**a, "since": a.get("since") if a.get("since") is not None or a.get("all") else 0}),
    StudentCommand("follow", None, "Show state changes and the log until the job ends (Ctrl-C leaves it running)", "read", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True)],
        _follow, lambda j: explain_job(j), surfaces=CLI, exit_code=lambda j: 0 if j.get("state") == "succeeded" else 3),
    StudentCommand("wait", "cmjobs_job_wait", "Wait up to timeout_s for a job's state to change, then return it", "read", [
        Arg("job_id", "string", "job_… or gr_… id", required=True),
        Arg("timeout_s", "integer", "how long to wait, 10–120 s (default 60)", default=60, minimum=10, maximum=120)],
        _wait, _fmt_job, untrusted=True, surfaces=MCP, note="Polls every 10 s. Call it again to keep waiting; never resubmit a job because it is slow."),
    StudentCommand("outputs", "cmjobs_job_outputs", "What a job wrote to out/: path, size and SHA-256", "read", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True)],
        _outputs, _fmt_outputs),
    StudentCommand("download", "cmjobs_download", "Download a job's outputs and check each file's SHA-256", "write", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True),
        Arg("dest", "string", "folder to save into (default outputs)", default="outputs", path="dir")],
        _download, _fmt_download),
    StudentCommand("upload", "cmjobs_upload", "Upload a dataset file (≤ 2 GB); returns its artifact id ar_… for submit", "write", [
        Arg("path", "string", "the file to upload", required=True, positional=True, path="file"),
        Arg("name", "string", "name to store it under (default: the file name)")],
        _upload, lambda r: f"Uploaded {r['path']} ({r['bytes']} bytes) as {r['artifact_id']}. Use it with: submit … --input {r['artifact_id']}"),
    StudentCommand("submit", "cmjobs_job_submit", "Submit a GPU job; reserves up to max_wall_s of your group's GPU time and uses one run", "spend", [
        Arg("entrypoint", "string", "recipe: lora-sft, qlora-sft, whisper-ft or bpe-tokenizer", required=True, positional=True),
        Arg("params", "object", "the recipe's settings, e.g. {\"base_model\": \"Qwen/Qwen2.5-3B\", \"epochs\": 2, \"batch_size\": 8}", surfaces=MCP),
        Arg("param", "array", "a setting as name=value, repeatable (e.g. --param epochs=2)", parse=parse_param, surfaces=CLI),
        Arg("params_file", "string", "a JSON file with the settings", surfaces=CLI),
        Arg("inputs", "array", "artifact ids ar_… from upload", flag="--input"),
        Arg("files", "array", "a dataset file to upload first, repeatable", flag="--file", surfaces=CLI),
        Arg("card_class", "string", "GPU class: a16 (default), or l20 with a booking", flag="--card"),
        Arg("max_wall_s", "integer", "longest it may run, in seconds (CLI also takes 90m, 2h); default 3600", default=3600,
            minimum=60, maximum=14400, flag="--max-wall", parse=parse_duration),
        Arg("run_name", "string", "8–128 of A–Z a–z 0–9 _ . : -; the same run name and settings return the first job", required=True, cli_optional=True),
        Arg("booking", "string", "a booking id bk_… to run on your group's booked L20"),
        Arg("follow", "boolean", "follow the job until it ends", surfaces=CLI)],
        _submit, _fmt_submit, preview=_preview_submit, cli_normalize=_submit_normalize, cli_command=_cli_submit,
        note="Never resubmit automatically: a new run needs a new run_name, and a failed job should be read (cmjobs_job_get, cmjobs_job_logs) first."),
    StudentCommand("cancel", "cmjobs_job_cancel", "Cancel your group's job: free before it starts, charged for the time used after", "spend", [
        Arg("job_id", "string", "job_… or gr_… id", required=True, positional=True),
        Arg("reason", "string", "why (kept with the job)")],
        _cancel, _fmt_cancel, preview=_preview_cancel, cli_command=_cli_simple("cancel", "job_id")),
    StudentCommand("bookings", "cmjobs_bookings_list", "Your group's L20 bookings, newest window first", "read", [],
                   lambda c, a: c.bookings(), _fmt_bookings, untrusted=True),
    StudentCommand("booking", "cmjobs_booking_get", "One booking: its window, state, time held and jobs", "read", [
        Arg("booking_id", "string", "bk_… id", required=True, positional=True)],
        lambda c, a: c.booking(a["booking_id"]), format_booking, untrusted=True),
    StudentCommand("wait-booking", None, "Wait until a booking's window opens", "read", [
        Arg("booking_id", "string", "bk_… id", required=True, positional=True)],
        lambda c, a: c.wait_for_booking(a["booking_id"]), format_booking, surfaces=CLI),
    StudentCommand("release", "cmjobs_booking_release", "Give a booked L20 back early: free before the window, charged for the time held after", "spend", [
        Arg("booking_id", "string", "bk_… id", required=True, positional=True),
        Arg("reason", "string", "why (kept with the booking)")],
        lambda c, a: c.release_booking(a["booking_id"], a.get("reason")), format_booking, preview=_preview_release,
        cli_command=_cli_simple("release", "booking_id")),
]
BY_NAME = {c.name: c for c in STUDENT_COMMANDS}
BY_TOOL = {c.tool: c for c in STUDENT_COMMANDS if c.tool}


# ---------------------------------------------------------------- command line

_ASK = object()


def _key_command(a: Any, out: Callable[[str], None]) -> int:
    env = (os.environ.get("CM_GROUP_KEY") or "").strip()
    if a.key_cmd == "set":
        if sys.stdin is not None and sys.stdin.isatty():
            import getpass
            key = getpass.getpass("Group key (gk_…, hidden as you paste): ").strip()
        else:
            key = (sys.stdin.readline() if sys.stdin else "").strip()
        try:
            path, warning = write_key_file(key)
        except CmError as e:
            out(str(e))
            return 1
        out(f"Saved the key for group {group_of(key)} to {path}, readable by your user only.")
        if warning:
            out(f"Warning: {warning}.")
        if env:
            out("Note: CM_GROUP_KEY is set in this environment, and it is used instead of the file.")
        return 0
    f, stored = key_file(), read_key_file()
    if a.key_cmd == "forget":
        gone = forget_key_file()
        out(f"Removed {gone}." if gone else f"There was no key file ({f}).")
        if env:
            out("CM_GROUP_KEY is still set in this environment.")
        return 0
    lines = []
    if env:
        lines.append(f"Using CM_GROUP_KEY from the environment (group {group_of(env)})." if env.startswith("gk_")
                     else "CM_GROUP_KEY is set but doesn't hold a group key (it should start with gk_).")
    if stored:
        lines.append(f"Key file {f}: group {group_of(stored)}" + (", not used while CM_GROUP_KEY is set." if env else ", in use."))
    elif not env:
        lines.append(f"No group key yet (no CM_GROUP_KEY, no key file at {f}). Run: python cmjobs.py key set")
    out("\n".join(lines))
    return 0 if env or stored else 1


def build_parser() -> Any:
    import argparse
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="print the raw result as JSON")
    common.add_argument("--url", default=argparse.SUPPRESS, help="the service address (default CM_URL)")
    p = argparse.ArgumentParser(prog="cmjobs", parents=[common],
                                description="Your group's GPU jobs, budget and model menu (INT6138). The group key comes from "
                                            "CM_GROUP_KEY or `cmjobs key set`; it is never printed.")
    sub = p.add_subparsers(dest="cmd", required=True, metavar="COMMAND")
    k = sub.add_parser("key", help="save, check or remove your group key on this machine", parents=[common])
    ks = k.add_subparsers(dest="key_cmd", required=True, metavar="ACTION")
    ks.add_parser("set", help="save the key (hidden prompt, or one line on stdin)")
    ks.add_parser("status", help="which group and where the key comes from (never the key)")
    ks.add_parser("forget", help="delete the saved key file")
    for cmd in STUDENT_COMMANDS:
        if "cli" not in cmd.surfaces:
            continue
        sp = sub.add_parser(cmd.name, help=cmd.summary, description=cmd.summary, parents=[common])
        for arg in cmd.args:
            if "cli" not in arg.surfaces:
                continue
            conv = arg.parse or {"integer": int, "string": str, "array": str}.get(arg.type, str)
            if arg.positional:
                sp.add_argument(arg.name, type=conv, help=arg.help, **({} if arg.required else {"nargs": "?", "default": arg.default}))
                continue
            flag = arg.flag or "--" + arg.name.replace("_", "-")
            if arg.type == "boolean":
                sp.add_argument(flag, dest=arg.name, action="store_true", help=arg.help)
            elif arg.type == "array":
                sp.add_argument(flag, dest=arg.name, action="append", type=conv, help=arg.help)
            else:
                sp.add_argument(flag, dest=arg.name, type=conv, default=arg.default, choices=arg.enum, help=arg.help,
                                required=arg.required and not arg.cli_optional)
        if cmd.kind == "spend":
            sp.add_argument("--yes", action="store_true", help="don't ask to confirm (for scripts)")
    return p


def main(argv: Optional[List[str]] = None, out: Callable[[str], None] = print, ask: Any = _ASK,
         err: Optional[Callable[[str], None]] = None) -> int:
    """The student CLI (spec 09 §2), the same calls as the notebook, for a terminal or a group's AI coding agent:

        python cmjobs.py key set                       # once; hidden prompt
        python cmjobs.py balance
        python cmjobs.py upload train.jsonl
        python cmjobs.py submit qlora-sft --param epochs=2 --input ar_… --max-wall 2h --run-name lab3-run1
        python cmjobs.py follow job_…
        python cmjobs.py download job_… --dest outputs

    Exit codes: 0 done; 1 refused (the message says why); 2 usage error or not confirmed; 3 `follow` ended
    in a state other than succeeded. Spend commands (submit, cancel, release) show what they will do and ask
    for the run name or id to be typed back, unless --yes. Without a terminal and without --yes they change nothing.
    """
    try:
        a = build_parser().parse_args(argv)
    except SystemExit as e:
        return int(e.code or 0)
    as_json = bool(getattr(a, "json", False))
    key: Optional[str] = None

    def say(s: str) -> None:
        out(scrub(s, key))

    def notice(s: str) -> None:
        (err or (lambda t: print(t, file=sys.stderr)))(scrub(s, key)) if as_json else say(s)

    if a.cmd == "key":
        return _key_command(a, say)
    cmd = BY_NAME[a.cmd]
    args = {arg.name: getattr(a, arg.name) for arg in cmd.args if "cli" in arg.surfaces and hasattr(a, arg.name)}
    try:
        # Never prompt for the key: an AI agent running this has no one at the keyboard, and would hang.
        cm = Client(getattr(a, "url", None), out=notice, prompt=False)
        key = cm._key
        if cmd.cli_normalize:
            args = cmd.cli_normalize(args)
        if cmd.kind == "spend":
            pv = cmd.preview(cm, args)  # type: ignore[misc]
            if pv.refusal:
                raise pv.refusal
            notice(pv.text)
            if not getattr(a, "yes", False):
                asker = (input if sys.stdin is not None and sys.stdin.isatty() else None) if ask is _ASK else ask
                if asker is None:
                    notice("Nothing was done. This uses or ends paid GPU time, so it needs you to confirm: run it in a terminal, "
                           "or add --yes.")
                    return 2
                typed = asker(f"Type {pv.target} to confirm (anything else cancels): ")
                if (typed or "").strip() != pv.target:
                    notice("Nothing was done.")
                    return 2
        result = cmd.run(cm, args)
        say(json.dumps(result, indent=2, ensure_ascii=False) if as_json else cmd.format(result))
        if cmd.name == "submit" and args.get("follow"):
            final = cm.follow(result)
            notice(explain_job(final))
            return 0 if final.get("state") == "succeeded" else 3
        return cmd.exit_code(result) if cmd.exit_code else 0
    except CmError as e:
        if as_json:
            say(json.dumps({"error": {"code": e.code, "message": e.message, "request_id": e.request_id}}, ensure_ascii=False))
        else:
            say(str(e))
        return 1
    except KeyboardInterrupt:
        notice("Stopped. Anything already submitted keeps running.")
        return 130


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        try:  # a Windows console's code page can't show ≤, → or …
            stream.reconfigure(errors="replace")  # type: ignore[attr-defined]
        except (AttributeError, ValueError):
            pass
    sys.exit(main())
