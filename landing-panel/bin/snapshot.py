#!/usr/bin/env python3
"""The state of one repository's landing train, as one JSON object on stdout. Read-only.

    snapshot.py [--repo DIR] [--queue DIR] [--no-ci]

--repo is any directory inside the repository (default: the working directory). The queue is the one
land.sh uses for that repository, land-queue-<id of the repository> in the temporary folder (/tmp on
Linux, the user's Temp folder on Windows), unless --queue or LAND_QUEUE names another.

It runs on Linux and on Windows, and reads nothing only one of them has: which landings are alive is
read from the locks land.sh holds (land-lock.py), not from a list of processes.

FACTS ONLY. Everything here is read from what land.sh wrote down, never inferred from a log or from an
entry disappearing:
  $QUEUE/*.entry, *.result        who is queued and how each ended
  $QUEUE/*.alive                  locked for as long as that landing runs
  $QUEUE/pre-<pid>.checking/.info locked while a landing is in its checks before the queue; which branch
  $QUEUE/attempts/*.json          each train: its riders, suspects, blame, outcome (land-record.py)
  $QUEUE/history.jsonl            one line per settled entry, a refusal with its summary
  $QUEUE/train-<lead>-<n>.log     the running train's gates: the `[gates]` lines gates.sh prints
  $QUEUE/halving                  how many branches a red train left under suspicion
plus `git` for the repository and (unless --no-ci or "land_main_ci": false) `gh` for the hosted CI runs
of the branch changes land on.

It writes two small caches of its own, outside the queue and the repository
(~/.cache/land-train-panel/<id>/, or %LOCALAPPDATA%\\land-train-panel\\<id>\\ on Windows): the last CI answer (60 s) and how long each gate usually takes.
A repository with no landing train answers {"installed": false} and reads nothing else.
"""
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
NOW = time.time()


# ---- the lock land.sh's helper holds (land-lock.py): the same test, on Linux and on Windows -------------
if os.name == "nt":
    import msvcrt

    def try_lock(fd):
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False

    def unlock(fd):
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
else:
    import fcntl

    def try_lock(fd):
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False

    def unlock(fd):
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass


def is_held(path):
    """Whether a live process holds the lock on `path`: that is what "this landing is running" means."""
    try:
        fd = os.open(path, os.O_RDWR)
    except OSError:
        return False
    try:
        if try_lock(fd):
            unlock(fd)
            return False
        return True
    finally:
        os.close(fd)


def posix_cksum(data):
    """What the `cksum` program prints first for these bytes (POSIX CRC): land.sh names its queue with it."""
    crc = 0
    length = len(data)
    tail = b""
    while length:
        tail += bytes([length & 0xFF])
        length >>= 8
    for byte in data + tail:
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if crc & 0x80000000 else (crc << 1) & 0xFFFFFFFF
    return crc ^ 0xFFFFFFFF


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


# On Windows, a console program (git, gh, docker) started by a process that has no console of its own,
# such as pythonw, gets a new console window. The panel polls every 3 seconds, so each one would flash a
# window on the person's screen. CREATE_NO_WINDOW gives it a console that is never shown.
NO_WINDOW = {"creationflags": 0x08000000} if os.name == "nt" else {}


def run(argv, cwd=None, timeout=10):
    try:
        p = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=timeout, **NO_WINDOW)
        return p.stdout if p.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def repository(start):
    """(top of this worktree, the main checkout, the id land.sh keys its queue on), or None outside a repository."""
    top = run(["git", "-C", start, "rev-parse", "--show-toplevel"])
    common = run(["git", "-C", start, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    if not top or not common:
        return None
    # land.sh: `git rev-parse --path-format=absolute --git-common-dir | cksum | cut -d' ' -f1`, newline included.
    repo_id = str(posix_cksum(common.strip().encode("utf-8") + b"\n"))
    common = common.strip()
    main = os.path.dirname(common) if os.path.basename(common) == ".git" else common
    return top.strip(), main, repo_id


def setting(top, key, default):
    data = read_json(os.path.join(top, ".claude", "dev-kit.json"))
    value = data.get(key) if isinstance(data, dict) else None
    return value if type(value) is type(default) else default





def panel_groups(top):
    """The groups the project names for its containers: "panel_groups" in .claude/dev-kit.json, a label and
    the name fragments that belong to it, in the order they are shown. For example
    {"APP": ["shop-api", "shop-web"], "DB": ["postgres"]}."""
    data = read_json(os.path.join(top, ".claude", "dev-kit.json"))
    raw = data.get("panel_groups") if isinstance(data, dict) else None
    if not isinstance(raw, dict):
        return []
    return [(str(label)[:6].upper(), [str(x) for x in fragments]) for label, fragments in raw.items()
            if isinstance(fragments, list)]


def read_entries(queue):
    entries = []
    for path in sorted(glob.glob(os.path.join(queue, "*.entry"))):
        parts = (read(path) or "").rstrip("\n").split("\t")
        if len(parts) < 5 or not parts[0].isdigit():
            continue
        pid, branch, sha, alone, _worktree = parts[:5]
        result = (read(path[:-6] + ".result") or "").split()
        try:
            since = int(os.path.basename(path).split("-", 1)[0]) / 1e9
        except ValueError:
            since = os.path.getmtime(path)
        entries.append({
            "pid": int(pid), "branch": branch, "sha": sha[:8], "fullSha": sha, "alone": alone == "1",
            "alive": is_held(path[:-6] + ".alive"),
            "since": since, "result": result[0] if result else None,
            "resultDetail": result[1] if len(result) > 1 else None, "inTrain": None, "suspect": None,
        })
    return entries


def typical_times(cache_dir, train_key, finished):
    """Median of the last five measured times of each gate; records this train's finished gates once."""
    path = os.path.join(cache_dir, "typical.json")
    state = read_json(path) or {"seen": [], "gates": {}}
    changed = False
    for gate, secs in finished.items():
        key = f"{train_key}:{gate}"
        if key not in state["seen"]:
            state["seen"] = (state["seen"] + [key])[-400:]
            state["gates"][gate] = (state["gates"].get(gate, []) + [secs])[-5:]
            changed = True
    if changed:
        # Written whole and moved into place. Two panels writing at once lose one sample at worst.
        try:
            os.makedirs(cache_dir, exist_ok=True)
            tmp = f"{path}.{os.getpid()}"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(state, f)
            os.replace(tmp, path)
        except OSError:
            pass
    return {gate: sorted(xs)[len(xs) // 2] for gate, xs in state.get("gates", {}).items() if xs}


def read_train(queue, cache_dir):
    """The newest attempt record and its log: the running train, or the last one."""
    records = []
    for path in glob.glob(os.path.join(queue, "attempts", "*.json")):
        record = read_json(path)
        if isinstance(record, dict) and record.get("startedAt"):
            records.append(record)
    if not records:
        return None, None
    record = max(records, key=lambda r: r["startedAt"])
    lead, attempt = record.get("lead"), record.get("attempt")
    # Running: the record is still open and the lead's own landing is alive (it queued as <time>-<pid>).
    running = record.get("endedAt") is None and any(is_held(p) for p in glob.glob(os.path.join(queue, f"*-{lead}.alive")))
    log = record.get("log") or os.path.join(queue, f"train-{lead}-{attempt}.log")
    text = ANSI.sub("", read(log) or "")
    try:
        mtime = os.path.getmtime(log)
    except OSError:
        mtime = record.get("endedAt") or record["startedAt"]

    day0 = time.mktime(time.localtime(mtime)[:3] + (0, 0, 0, 0, 0, -1))

    def at(hms):
        hh, mm, ss = (int(x) for x in hms.split(":"))
        t = day0 + hh * 3600 + mm * 60 + ss
        return t - 86400 if t > mtime + 60 else t   # a gate that started before midnight

    names = []
    listed = re.findall(r"^\[gates\] gates: (.*)$", text, re.M)
    if listed:
        names = listed[-1].split()
    started = {name: at(t) for t, name in re.findall(r"^\[gates\] (\d\d:\d\d:\d\d) started (\w+)", text, re.M)}
    finished = {name: (verdict, int(secs)) for name, verdict, secs in
                re.findall(r"^\[gates\] \d\d:\d\d:\d\d finished (\w+): (pass|FAIL) \((\d+)s\)", text, re.M)}
    for name in list(started) + list(finished):
        if name not in names:
            names.append(name)
    typical = typical_times(cache_dir, f"{lead}-{attempt}", {n: s for n, (_, s) in finished.items()})
    gates = []
    for name in names:
        if name in finished:
            state, secs = ("pass" if finished[name][0] == "pass" else "fail"), finished[name][1]
        elif name in started:
            state, secs = ("run" if running else "stopped"), None
        else:
            state, secs = "wait", None
        gates.append({"name": name, "state": state, "secs": secs, "typical": typical.get(name),
                      "startedAt": started.get(name)})

    history = []
    for r in sorted((r for r in records if r.get("lead") == lead), key=lambda r: r.get("attempt") or 0):
        history.append({"attempt": r.get("attempt"), "kind": r.get("kind"), "outcome": r.get("outcome"),
                        "riders": [x.get("branch") for x in r.get("riders") or []],
                        "landed": [x.get("branch") for x in r.get("landed") or []],
                        "refused": [x.get("branch") for x in r.get("refused") or []]})
    blame = record.get("blame") or {}
    train = {"lead": lead, "attempt": attempt, "running": running, "kind": record.get("kind"),
             "startedAt": record["startedAt"], "endedAt": record.get("endedAt"), "outcome": record.get("outcome"),
             "blameRun": blame.get("branch"), "blameWhy": blame.get("why"),
             "revertsOk": "[landing-reverts] ok" in text, "gates": gates, "attempts": history[-8:]}
    return train, record


def prequeue(queue):
    """Landings in their checks before the queue. Each holds the lock on `pre-<pid>.checking` while they run,
    and says in `pre-<pid>.info` which branch, since when, and what it is doing."""
    found = []
    for mark in glob.glob(os.path.join(queue, "pre-*.checking")):
        if not is_held(mark):
            continue                    # a landing that ended, or died: its mark is not read
        base = mark[: -len(".checking")]
        parts = (read(base + ".info") or "").rstrip("\n").split("\t")
        if len(parts) < 3 or not parts[0]:
            continue
        try:
            since = float(parts[1])
            pid = int(os.path.basename(base)[len("pre-"):])
        except ValueError:
            continue
        found.append({"pid": pid, "branch": parts[0], "since": since, "stage": parts[2]})
    return sorted(found, key=lambda x: x["since"])


OUTCOME_WORDS = {"main-red": "refused: main CI was red", "withdrawn": "withdrawn", "amended": "refused: amended while waiting",
                 "conflict": "refused: conflicts", "aborted": "attempt aborted", "error": "land.sh error",
                 "gave-up": "gave up", "dry-run": "dry run", "red": "refused: gates red"}
NEEDS_FIXING = ("red", "conflict", "amended", "reverts", "migration-clash", "quick", "checks")


def read_history(queue, entries, waiting_before_queue):
    lines = []
    for raw in (read(os.path.join(queue, "history.jsonl")) or "").splitlines():
        try:
            lines.append(json.loads(raw))
        except ValueError:
            pass
    rides = {}
    for path in glob.glob(os.path.join(queue, "attempts", "*.json")):
        for rider in (read_json(path) or {}).get("riders") or []:
            rides[rider.get("sha")] = rides.get(rider.get("sha"), 0) + 1
    landings, tries, latest = [], {}, {}
    for h in lines:
        branch = h.get("branch") or "?"
        tries[branch] = tries.get(branch, 0) + 1
        outcome = h.get("outcome") or "?"
        summary = h.get("summary") or {}
        why = OUTCOME_WORDS.get(outcome, "" if outcome == "landed" else f"refused: {outcome}")
        landings.append({"label": branch + (f" · {why}" if why else ""), "branch": branch, "sha": (h.get("sha") or "")[:8],
                         "outcome": outcome, "endedAt": h.get("at"), "queuedAt": h.get("queuedAt"),
                         "trains": rides.get(h.get("sha")), "tries": tries[branch]})
        if outcome == "landed":
            tries[branch] = 0
        latest[branch] = (h, summary)
    live = {e["branch"] for e in entries if e["alive"] and not e["result"]} | {x["branch"] for x in waiting_before_queue}
    needs = []
    for branch, (h, summary) in latest.items():
        reason = summary.get("reason") or h.get("outcome")
        # Only what the BRANCH must fix. Not landed, not main-red (main's CI, not the branch), not withdrawn.
        if reason not in NEEDS_FIXING:
            continue
        needs.append({"branch": branch, "sha": (h.get("sha") or "")[:8], "outcome": reason, "at": h.get("at") or NOW,
                      "gates": summary.get("gates") or [], "log": summary.get("log") or h.get("log"),
                      "tests": [t.get("name", "") for t in (summary.get("tests") or [])][:4],
                      "moreTests": max(0, len(summary.get("tests") or []) - 4) + (summary.get("moreTests") or 0),
                      "next": summary.get("next") or "", "culprit": summary.get("culprit") or "",
                      "status": "queued again" if branch in live else "not re-queued"})
    needs.sort(key=lambda n: -n["at"])
    return landings[-10:], needs


def main_ci(main, workflow, cache_dir, branch="main"):
    """The newest commits on origin/main with their CI outcome. Asked at most once a minute."""
    path = os.path.join(cache_dir, f"main-ci-{branch}.json".replace("/", "_"))
    cached = read_json(path)
    if cached and NOW - cached.get("at", 0) < 60:
        return cached["value"]
    stale = cached["value"] if cached else {"state": "unknown", "sha": None, "commits": []}
    log = run(["git", "-C", main, "log", f"origin/{branch}", "-8", "--format=%H%x09%ct%x09%s"])
    raw = run(["gh", "run", "list", "--branch", branch, "--workflow", os.path.basename(workflow), "--event", "push",
               "--limit", "25", "--json", "headSha,conclusion,status"], cwd=main, timeout=20)
    if log is None or raw is None:
        return stale
    try:
        runs = {r["headSha"]: r for r in json.loads(raw or "[]")}
    except (ValueError, KeyError, TypeError):
        return stale
    commits, current, group = [], None, 0
    for line in log.splitlines():
        sha, when, subject = (line.split("\t", 2) + ["", ""])[:3]
        own = runs.get(sha)
        if own or current is None:
            group += 1      # a new push, or the newest commits whose run has not appeared yet
        current = own or current
        r = own or current
        if r is None:
            outcome = "none"
        elif r.get("status") != "completed":
            outcome = "running"
        elif r.get("conclusion") == "success":
            outcome = "pass"
        elif r.get("conclusion") in ("failure", "timed_out", "startup_failure"):
            outcome = "fail"
        else:
            outcome = "none"    # cancelled or skipped: not a verdict
        commits.append({"sha": sha[:9], "at": int(when or 0), "subject": subject, "outcome": outcome, "push": group})
    verdict = next((c for c in commits if c["outcome"] in ("pass", "fail")), None)
    state = "running" if commits and commits[0]["outcome"] == "running" and not verdict else (verdict["outcome"] if verdict else "none")
    if verdict and verdict["outcome"] == "fail":
        state = "fail"      # land.sh refuses on the newest COMPLETED run, whatever is running now
    value = {"state": state, "sha": (verdict or (commits[0] if commits else {})).get("sha"), "commits": commits}
    try:
        os.makedirs(cache_dir, exist_ok=True)
        with open(path + f".{os.getpid()}", "w", encoding="utf-8") as f:
            json.dump({"at": NOW, "value": value}, f)
        os.replace(path + f".{os.getpid()}", path)
    except OSError:
        pass
    return value


def cpu_times():
    """(busy, total) processor time since the machine started, in one unit; None when it cannot be read."""
    if os.name == "nt":
        import ctypes

        class FileTime(ctypes.Structure):
            _fields_ = [("low", ctypes.c_ulong), ("high", ctypes.c_ulong)]

        idle, kernel, user = FileTime(), FileTime(), FileTime()
        try:
            if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
                return None
        except (AttributeError, OSError):
            return None
        value = lambda t: (t.high << 32) | t.low
        total = value(kernel) + value(user)          # on Windows, kernel time includes idle time
        return total - value(idle), total
    fields = (read("/proc/stat") or "").split("\n", 1)[0].split()[1:]
    try:
        numbers = [int(x) for x in fields[:8]]
    except ValueError:
        return None
    if len(numbers) < 5:
        return None
    return sum(numbers) - numbers[3] - numbers[4], sum(numbers)       # all but idle and waiting on disk


def disk_counters(drive_of):
    """(bytes read, bytes written) since the machine started, over every disk of the machine; None when it
    does not say.

    Linux: every whole disk in /proc/diskstats (not its partitions, not loop or RAM devices).
    Windows: every physical drive that answers; failing that, the drive the repository is on.
    """
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        class DiskPerformance(ctypes.Structure):
            _fields_ = [("BytesRead", ctypes.c_longlong), ("BytesWritten", ctypes.c_longlong),
                        ("ReadTime", ctypes.c_longlong), ("WriteTime", ctypes.c_longlong), ("IdleTime", ctypes.c_longlong),
                        ("ReadCount", wintypes.DWORD), ("WriteCount", wintypes.DWORD), ("QueueDepth", wintypes.DWORD),
                        ("SplitCount", wintypes.DWORD), ("QueryTime", ctypes.c_longlong),
                        ("StorageDeviceNumber", wintypes.DWORD), ("StorageManagerName", ctypes.c_wchar * 8)]

        try:
            kernel = ctypes.windll.kernel32
            kernel.CreateFileW.restype = wintypes.HANDLE
            kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                           wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
            kernel.DeviceIoControl.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                                               ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
            kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        except (AttributeError, OSError):
            return None

        def counters_of(device):
            """One device's (read, written), or None. No access is asked for, so no administrator is needed."""
            try:
                handle = kernel.CreateFileW(device, 0, 3, None, 3, 0, None)
                if handle is None or handle == wintypes.HANDLE(-1).value:
                    return None
                try:
                    perf, got = DiskPerformance(), wintypes.DWORD(0)
                    if not kernel.DeviceIoControl(handle, 0x00070020, None, 0, ctypes.byref(perf), ctypes.sizeof(perf), ctypes.byref(got), None):
                        return None
                    return perf.BytesRead, perf.BytesWritten
                finally:
                    kernel.CloseHandle(handle)
            except (OSError, ValueError):
                return None

        found = [c for c in (counters_of("\\\\.\\PhysicalDrive%d" % n) for n in range(32)) if c]
        if found:
            return sum(c[0] for c in found), sum(c[1] for c in found)
        drive = os.path.splitdrive(os.path.abspath(drive_of))[0]
        return counters_of("\\\\.\\" + drive) if len(drive) == 2 and drive[1] == ":" else None
    read_total = write_total = 0
    found = False
    for line in (read("/proc/diskstats") or "").splitlines():
        fields = line.split()
        if len(fields) < 10 or fields[2].startswith(("loop", "ram", "zram")) or not os.path.isdir(f"/sys/block/{fields[2]}"):
            continue                # /sys/block lists whole disks only: a partition is not there
        try:
            read_total += int(fields[5]) * 512
            write_total += int(fields[9]) * 512
            found = True
        except ValueError:
            pass
    return (read_total, write_total) if found else None


def net_counters():
    """(bytes received, bytes sent) since the machine started, on the interface that has carried most; None
    when the machine does not say. One interface, not a sum: a machine lists the same traffic again under
    bridges, virtual switches and filter layers, and adding them counts it several times."""
    best = None
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        class IfRow(ctypes.Structure):
            _fields_ = [("wszName", ctypes.c_wchar * 256), ("dwIndex", wintypes.DWORD), ("dwType", wintypes.DWORD),
                        ("dwMtu", wintypes.DWORD), ("dwSpeed", wintypes.DWORD), ("dwPhysAddrLen", wintypes.DWORD),
                        ("bPhysAddr", ctypes.c_ubyte * 8), ("dwAdminStatus", wintypes.DWORD), ("dwOperStatus", wintypes.DWORD),
                        ("dwLastChange", wintypes.DWORD), ("dwInOctets", wintypes.DWORD), ("dwInUcastPkts", wintypes.DWORD),
                        ("dwInNUcastPkts", wintypes.DWORD), ("dwInDiscards", wintypes.DWORD), ("dwInErrors", wintypes.DWORD),
                        ("dwInUnknownProtos", wintypes.DWORD), ("dwOutOctets", wintypes.DWORD), ("dwOutUcastPkts", wintypes.DWORD),
                        ("dwOutNUcastPkts", wintypes.DWORD), ("dwOutDiscards", wintypes.DWORD), ("dwOutErrors", wintypes.DWORD),
                        ("dwOutQLen", wintypes.DWORD), ("dwDescrLen", wintypes.DWORD), ("bDescr", ctypes.c_ubyte * 256)]

        try:
            helper = ctypes.windll.iphlpapi
            size = wintypes.ULONG(0)
            helper.GetIfTable(None, ctypes.byref(size), False)
            if size.value < 4:
                return None
            table = ctypes.create_string_buffer(size.value)
            if helper.GetIfTable(table, ctypes.byref(size), False) != 0:
                return None
            count = wintypes.DWORD.from_buffer(table).value
            for i in range(count):
                offset = 4 + i * ctypes.sizeof(IfRow)
                if offset + ctypes.sizeof(IfRow) > size.value:
                    break
                row = IfRow.from_buffer(table, offset)
                if row.dwType == 24:                    # the loopback interface
                    continue
                pair = (row.dwInOctets, row.dwOutOctets)
                if best is None or sum(pair) > sum(best):
                    best = pair
        except (AttributeError, OSError, ValueError):
            return None
        return best
    for line in (read("/proc/net/dev") or "").splitlines()[2:]:
        name, _, rest = line.partition(":")
        fields = rest.split()
        if name.strip() == "lo" or len(fields) < 9:
            continue
        try:
            pair = (int(fields[0]), int(fields[8]))
        except ValueError:
            continue
        if best is None or sum(pair) > sum(best):
            best = pair
    return best


def rates(cache_dir, drive_of):
    """What the machine did between the last reading and this one: the share of the processors that was busy,
    and megabytes a second read from disk, written to it, received and sent. The first time, over a fifth
    of a second. Each is None when the machine does not say."""
    path = os.path.join(cache_dir, "host.json")

    def sample():
        return {"at": time.time(), "cpu": cpu_times(), "disk": disk_counters(drive_of), "net": net_counters()}

    now = sample()
    before = read_json(path)
    if not (isinstance(before, dict) and 0.05 < now["at"] - before.get("at", 0) < 60):
        before = now
        time.sleep(0.2)                              # no recent reading to measure from: take two now
        now = sample()
    seconds = max(now["at"] - before["at"], 1e-6)

    def per_second(key, index, wraps_at=None):
        a, b = before.get(key), now.get(key)
        if not a or not b:
            return None
        moved = b[index] - a[index]
        if moved < 0 and wraps_at:                   # a counter that starts again from nought (32 bits on Windows)
            moved += wraps_at
        return round(max(0, moved) / seconds / 2**20, 2) if moved >= 0 else None

    cpu = None
    if before.get("cpu") and now.get("cpu") and now["cpu"][1] > before["cpu"][1]:
        cpu = round(min(1.0, max(0.0, (now["cpu"][0] - before["cpu"][0]) / (now["cpu"][1] - before["cpu"][1]))), 3)
    wrap = 2**32 if os.name == "nt" else None
    try:
        os.makedirs(cache_dir, exist_ok=True)
        tmp = f"{path}.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(now, f)
        os.replace(tmp, path)
    except OSError:
        pass
    return {"cpu": cpu, "diskRead": per_second("disk", 0), "diskWrite": per_second("disk", 1),
            "netDown": per_second("net", 0, wrap), "netUp": per_second("net", 1, wrap)}


def host(cache_dir, drive_of, configured=None):
    """Processor, memory, disk and network of the machine. Linux reports everything here. Windows reports
    everything Windows has: `load` is None there, because Windows keeps no load average.
    Disk space is the disk the repository is on; disk speed is every disk of the machine."""
    load, total, avail = None, 0, 0
    if os.name == "nt":
        import ctypes

        class MemoryStatus(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        status = MemoryStatus()
        status.dwLength = ctypes.sizeof(MemoryStatus)
        try:
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                total, avail = status.ullTotalPhys // 2**20, status.ullAvailPhys // 2**20
        except (AttributeError, OSError):
            pass
    else:
        try:
            load = list(os.getloadavg())
        except (AttributeError, OSError):
            load = None
        for line in (read("/proc/meminfo") or "").splitlines():
            key, _, value = line.partition(":")
            if key == "MemTotal" and value.split():
                total = int(value.split()[0]) // 1024
            elif key == "MemAvailable" and value.split():
                avail = int(value.split()[0]) // 1024
    moved = rates(cache_dir, drive_of)
    try:
        usage = shutil.disk_usage(drive_of)
        disk = {"totalGb": round(usage.total / 2**30, 1), "freeGb": round(usage.free / 2**30, 1),
                "readMbps": moved["diskRead"], "writeMbps": moved["diskWrite"]}
    except OSError:
        disk = None
    net = None if moved["netDown"] is None and moved["netUp"] is None else {"downMbps": moved["netDown"], "upMbps": moved["netUp"]}
    cores = os.cpu_count() or 1
    groups = breakdown(
        containers(cache_dir), configured or [],
        moved["cpu"] * cores if moved["cpu"] is not None else None,
        (total - avail) / 1024 if total else None,
        (moved["diskRead"] or 0) + (moved["diskWrite"] or 0) if moved["diskRead"] is not None else None,
        (moved["netDown"] or 0) + (moved["netUp"] or 0) if moved["netDown"] is not None else None)
    return {"cpu": moved["cpu"], "load": load, "cores": cores, "memTotalMb": total, "memAvailMb": avail,
            "disk": disk, "net": net, "groups": groups}


# ---- containers: who is using the machine ---------------------------------------------------------------
# Docker says what each container uses (`docker stats`), on Linux and under Docker Desktop on Windows alike,
# but it takes two or three seconds to answer, and the pane asks every three. So a look never waits for it:
# it reads the last answer from a file, and when that is more than a few seconds old it starts one
# background refresh that writes the next. The first look after a quiet spell therefore has no breakdown,
# and the one after it does.
CONTAINERS_FRESH = 4            # seconds an answer is used before a refresh is started
CONTAINERS_STALE = 45           # seconds after which an answer is not shown at all
SIZE = {"b": 1, "kb": 1e3, "mb": 1e6, "gb": 1e9, "tb": 1e12, "kib": 2**10, "mib": 2**20, "gib": 2**30, "tib": 2**40}


def size_bytes(text):
    """'1.17GiB', '64.6MB', '975kB', '0B' as bytes; 0.0 for anything else."""
    m = re.match(r"\s*([0-9.]+)\s*([A-Za-z]+)", text or "")
    if not m:
        return 0.0
    try:
        return float(m.group(1)) * SIZE.get(m.group(2).lower(), 0)
    except ValueError:
        return 0.0


def parse_docker_stats(text):
    """One row per container from `docker stats --no-stream --format '{{json .}}'`:
    name, processors in use, bytes of memory, and bytes since it started over the network and to disk."""
    rows = []
    for line in (text or "").splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or not d.get("Name"):
            continue
        try:
            cpu = float(str(d.get("CPUPerc", "0")).strip().rstrip("%") or 0) / 100.0
        except ValueError:
            cpu = 0.0
        net = [size_bytes(x) for x in str(d.get("NetIO", "")).split("/")]
        block = [size_bytes(x) for x in str(d.get("BlockIO", "")).split("/")]
        rows.append({"name": d["Name"], "cpu": cpu, "mem": size_bytes(str(d.get("MemUsage", "")).split("/")[0]),
                     "net": sum(net), "block": sum(block)})
    return rows


def refresh_containers(cache_dir):
    """Asks Docker once and writes the answer; run in the background by `containers`. Only one at a time."""
    try:
        os.makedirs(cache_dir, exist_ok=True)
        lock = os.open(os.path.join(cache_dir, "containers.lock"), os.O_RDWR | os.O_CREAT, 0o644)
    except OSError:
        return 0
    if not try_lock(lock):
        return 0                    # another look already started one
    path = os.path.join(cache_dir, "containers.json")
    before = read_json(path) or {}
    stats = run(["docker", "stats", "--no-stream", "--format", "{{json .}}"], timeout=25)
    if stats is None:
        rows, projects = None, {}   # no Docker here, or it is not running
    else:
        rows = parse_docker_stats(stats)
        # Which compose project each container belongs to: the natural group when none is configured.
        listing = run(["docker", "ps", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project"}}'], timeout=10) or ""
        projects = dict(line.split("\t", 1) for line in listing.splitlines() if "\t" in line)
    now = time.time()
    if rows is not None:
        old = {r["name"]: r for r in before.get("rows") or []} if isinstance(before.get("rows"), list) else {}
        seconds = now - before.get("at", 0)
        for r in rows:
            r["project"] = projects.get(r["name"], "")
            o = old.get(r["name"])
            ok = o is not None and 0.5 < seconds < 120
            # megabytes a second since the answer before; nothing yet for a container first seen now
            r["netMbps"] = round(max(0.0, r["net"] - o["net"]) / seconds / 2**20, 2) if ok else 0.0
            r["diskMbps"] = round(max(0.0, r["block"] - o["block"]) / seconds / 2**20, 2) if ok else 0.0
    try:
        tmp = f"{path}.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"at": now, "rows": rows}, fh)
        os.replace(tmp, path)
    except OSError:
        pass
    return 0


def containers(cache_dir):
    """The last answer about the containers (a list of rows), or None when there is none recent enough or
    Docker is not here. Starts a background refresh when the answer is getting old."""
    path = os.path.join(cache_dir, "containers.json")
    cached = read_json(path)
    age = time.time() - cached.get("at", 0) if isinstance(cached, dict) else None
    # LAND_PANEL_NO_REFRESH=1: read the last answer but never start a refresh (the tests set it, so that no
    # background process outlives a test and holds a file in its folder).
    if (age is None or age > CONTAINERS_FRESH) and os.environ.get("LAND_PANEL_NO_REFRESH") != "1":
        try:
            quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
            if os.name == "nt":
                # No window, and no tie to the process that asked: whoever reads this script's output must
                # not be kept waiting for the refresh.
                quiet["creationflags"] = 0x00000008 | 0x00000200 | 0x08000000
            else:
                quiet["start_new_session"] = True
            subprocess.Popen([sys.executable, os.path.abspath(__file__), "--refresh-containers", cache_dir], **quiet)
        except OSError:
            pass
    if age is None or age > CONTAINERS_STALE:
        return None
    return cached.get("rows")


def group_of(row, configured):
    """The group a container is shown under: the first configured group one of whose fragments its name
    contains; else GATE for a throwaway gate database; else its compose project; else OTH."""
    name = row["name"].lower()
    for label, fragments in configured:
        if any(f and f.lower() in name for f in fragments):
            return label
    if name.startswith("gates-pg-"):
        return "GATE"
    project = (row.get("project") or "").strip()
    return project[:6].upper().rstrip("-_. ") or "OTH" if project else "OTH"


def breakdown(rows, configured, busy_cores, used_gb, disk_mbps, net_mbps):
    """Who is using the machine, by group: processors, gigabytes of memory, and megabytes a second of disk
    and network. HOST is what the containers do not account for. None when there is nothing to break down."""
    if not rows:
        return None
    sums = {}
    for r in rows:
        g = sums.setdefault(group_of(r, configured), {"cpu": 0.0, "mem": 0.0, "disk": 0.0, "net": 0.0})
        g["cpu"] += r.get("cpu", 0.0)
        g["mem"] += r.get("mem", 0.0) / 2**30
        g["disk"] += r.get("diskMbps", 0.0)
        g["net"] += r.get("netMbps", 0.0)
    # Configured groups first, in their order; then the busiest of the rest. At most four, the rest as OTH.
    first = [label for label, _ in configured if label in sums]
    rest = sorted((k for k in sums if k not in first and k != "OTH"), key=lambda k: -(sums[k]["cpu"] + sums[k]["mem"] / 4))
    order = (first + rest)[:4]
    other = sums.pop("OTH", {"cpu": 0.0, "mem": 0.0, "disk": 0.0, "net": 0.0})
    for k in list(sums):
        if k not in order:
            for key in other:
                other[key] += sums[k][key]
    if any(other.values()):
        order.append("OTH")
        sums["OTH"] = other
    out = {"order": order + ["HOST"], "cpu": {}, "mem": {}, "disk": {}, "net": {}}
    for k in order:
        for key in ("cpu", "mem", "disk", "net"):
            out[key][k] = round(sums[k][key], 2)
    host_of = lambda total, key: round(max(0.0, total - sum(out[key].values())), 2) if total is not None else 0.0
    out["cpu"]["HOST"] = host_of(busy_cores, "cpu")
    out["mem"]["HOST"] = host_of(used_gb, "mem")
    out["disk"]["HOST"] = host_of(disk_mbps, "disk")
    out["net"]["HOST"] = host_of(net_mbps, "net")
    return out


def user_cache():
    """The user's cache folder, by the one rule the kit's plugins share: $XDG_CACHE_HOME, else %LOCALAPPDATA%
    (set on Windows), else ~/.cache."""
    return os.environ.get("XDG_CACHE_HOME") or os.environ.get("LOCALAPPDATA") or os.path.expanduser("~/.cache")


KEEP_WARM_ALIVE = 11 * 60       # a session checks every five minutes; one that is silent this long has closed
KEEP_WARM_WINDOW = 60 * 60
KEEP_WARM_DROP = 24 * 3600


def keep_warm():
    """What the keep-warm plugin's sessions are doing, from the file each writes; None when the plugin is not
    in use (no session of this user has written one in a day).

    sessions   open sessions (their file was rewritten within eleven minutes)
    pinged     how many of them needed a ping in the last hour; the rest were kept warm by being used
    sent, replied, lastAt   pings in the last hour, how many were answered, and when the last one was
    nextAt     when the next ping is due if the session closest to its limit stays idle; None when no open
               session is waiting for one
    """
    folder = os.path.join(user_cache(), "spa-dev-kit", "keep-warm")
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    now = time.time()
    seen = alive = pinged = 0
    forks, next_at = [], None
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(folder, name)
        data = read_json(path)
        if not isinstance(data, dict):
            continue
        checked = data.get("checkedAt") or 0
        if now - checked > KEEP_WARM_DROP:
            try:
                os.remove(path)             # a session closed for a day: its file is done
            except OSError:
                pass
            continue
        seen += 1
        recent = [x for x in data.get("forks") or [] if isinstance(x, dict) and now - (x.get("at") or 0) <= KEEP_WARM_WINDOW]
        forks += recent
        if now - checked > KEEP_WARM_ALIVE:
            continue
        alive += 1
        pinged += 1 if recent else 0
        if data.get("stopped"):
            continue                        # it has stopped pinging until its person's next request
        tick = data.get("tickSecs") or 300
        anchor = data.get("tickAnchor") or checked
        due = (data.get("lastSentAt") or checked) + (data.get("idleSecs") or 3000)
        # The check runs on the session's own five-minute ticks: the first tick at or after `due` pings.
        at = anchor + max(0, -(-(due - anchor) // tick)) * tick
        while at < now - 1:
            at += tick
        next_at = at if next_at is None else min(next_at, at)
    if not seen:
        return None
    return {"sessions": alive, "pinged": pinged, "sent": len(forks), "replied": sum(1 for x in forks if x.get("ok")),
            "lastAt": max((x.get("at") or 0 for x in forks), default=None), "nextAt": next_at}


def snapshot(start, queue_override, with_ci):
    repo = repository(start)
    if repo is None:
        return {"now": NOW, "installed": False, "why": "not inside a git repository"}
    top, main, repo_id = repo
    # land.sh: /tmp/land-queue-<id>, which Git Bash on Windows keeps in the user's Temp folder.
    temp = tempfile.gettempdir() if os.name == "nt" else "/tmp"
    queue = queue_override or os.environ.get("LAND_QUEUE") or os.path.join(temp, f"land-queue-{repo_id}")
    has_script = any(os.path.isfile(os.path.join(base, "scripts", "landing", "land.sh")) for base in (top, main))
    if not has_script and not os.path.isdir(queue):
        return {"now": NOW, "installed": False, "repo": os.path.basename(main),
                "why": "no scripts/landing/land.sh here and no landing queue for this repository"}
    cache_dir = os.path.join(user_cache(), "land-train-panel", repo_id)

    entries = read_entries(queue)
    halving = (read(os.path.join(queue, "halving")) or "").strip()
    halving = int(halving) if halving.isdigit() else 0
    cap = setting(top, "land_train_cap", 6)
    train, record = read_train(queue, cache_dir)
    if train and train["running"]:
        riders = {x.get("sha") for x in record.get("riders") or []}
        suspects = {x.get("sha") for x in record.get("suspects") or []}
        for e in entries:
            e["inTrain"] = e["fullSha"] in riders
            e["suspect"] = e["fullSha"] in suspects
    before = prequeue(queue)
    landings, needs = read_history(queue, entries, before)
    ci_on = with_ci and setting(top, "land_main_ci", True)
    branch = setting(top, "main_branch", "main")
    ci = main_ci(main, setting(top, "ci_workflow", ".github/workflows/ci.yml"), cache_dir, branch) if ci_on else None
    return {"now": NOW, "installed": True, "repo": os.path.basename(main), "queue": queue,
            "branch": branch, "halving": halving, "limit": (halving + 1) // 2 if halving > 0 else cap,
            "entries": entries, "train": train, "prequeue": before, "needsFixing": needs, "landings": landings,
            "mainCi": ci, "host": host(cache_dir, top, panel_groups(top)), "keepWarm": keep_warm()}


def main(argv):
    if len(argv) == 2 and argv[0] == "--refresh-containers":
        return refresh_containers(argv[1])
    opts = {"--repo": os.getcwd(), "--queue": ""}
    with_ci, i = True, 0
    while i < len(argv):
        if argv[i] == "--no-ci":
            with_ci = False
            i += 1
        elif argv[i] in opts and i + 1 < len(argv):
            opts[argv[i]] = argv[i + 1]
            i += 2
        else:
            print(__doc__.strip().split("\n\n")[1], file=sys.stderr)
            return 2
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    json.dump(snapshot(opts["--repo"], opts["--queue"], with_ci), sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
