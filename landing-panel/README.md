# Landing train panel

A live panel, beside the chat, of the landing train of the repository your Claude Code session is
working in. It answers "where is my branch?" without reading a log.

| It shows | From |
|---|---|
| Who is checking before the queue, who is queued, who rides the running train | the queue entries and land.sh's record of each train |
| Each gate of the running train: running, passed, failed, time so far against its usual time | the `[gates]` lines `gates.sh` prints |
| A red train being split: who is under suspicion, a blame run and why | the same record |
| What needs fixing: each refused branch, its failed gates, failing tests and the next step | the refusal summary land.sh wrote |
| The last landings | land.sh's history |
| Whether `main`'s hosted CI is green (a red one blocks every landing) | `gh`, at most once a minute |
| Keep-warm, when that plugin is installed: open sessions, how many needed a ping, the last hour's pings, when the next is due | a small status file each session writes |
| The machine: processor use (with the load average on Linux), memory, how full the repository's disk is, how fast the disks are reading and writing, and network speed | the operating system |
| Who is using the machine: each of those four broken down by group of containers, and what no container accounts for | Docker, read in the background |

It reads only what the landing train writes down, so it never guesses. It reads; it changes nothing.

## Install

It needs the landing train in the repository ([`../landing/`](../landing/README.md)) and Python 3.9+
(`python3`, `python` or `py`).

```
/plugin marketplace add ZPrins/spa-dev-kit
/plugin install land-train-panel@spa-dev-kit
```

## Use

- The pane opens by itself when you start a Claude session in a repository that has the landing train,
  whether or not anyone is landing. Close it when you like.
- `/landing-train` opens it by hand.
- In a repository with no `scripts/landing/land.sh` it stays closed and asks the host almost nothing.
- The status line shows the running train and how many are waiting.
- A toast appears when a branch leaves the queue, when a train goes red, and when a branch is refused.

Each session that has the plugin polls every 3 seconds; one poll takes about 30 ms.

## Who is using the machine

When Docker is running, a key appears under each of the four machine lines, and the CPU and RAM bars
are cut into colours:

```
CPU  ████████░░░░  37% of 12 cores  ·  load 4.4
     ■SHOP 3.0  ■GATE 2.0  ■OTH 0.3  ■HOST 2.8  cores
```

A group is a compose project, by default, so a stack started with `docker compose` shows under its
project name. `GATE` is a gate's throwaway database, `OTH` is every other container, and `HOST` is
what no container accounts for: your editor, the gates' own build and test processes, everything
else. To name your own groups, by fragments of container names, add to `.claude/dev-kit.json`:

```json
{ "panel_groups": { "APP": ["shop-api", "shop-web"], "DB": ["postgres"] } }
```

Docker takes two or three seconds to answer, so the panel never waits for it: it shows the last
answer and fetches the next in the background. The breakdown appears a few seconds after the pane
opens, and is a few seconds behind the line above it.

## Windows

Linux is the reference. Windows shows the same lines in the same order, each read from Windows' own
counters.

| Part of the pane | On Windows |
|---|---|
| Train, gates, queue, refusals, last landings | Same as Linux: read from the same files and locks |
| CI on the landing branch | Same as Linux |
| CPU | Yes, without the load average, which Windows does not keep |
| RAM | Yes |
| DISK | Yes: how full the repository's drive is, and read and write speed over the physical drives |
| NET | Yes |
| Who is using the machine | Yes, when Docker is running |
| Keep-warm | Yes, when that plugin is installed |

It needs Git for Windows and Python 3.9+ (`python3`, `python` or `py`).

The panel polls every 3 seconds, so it must not open a window each time. It starts the reader with
`pythonw`, the Python that has no console, when there is one, and the reader starts `git`, `gh` and
`docker` with their consoles hidden. Without `pythonw` it falls back to `python3`, `python` or `py`,
and a console window may then flash on each poll.

What is proven, and how:

| Checked | By |
|---|---|
| The reader's 17 tests, and the reader watching one real landing from start to finish | Automated, on `windows-latest`, on every push |
| A program the reader starts gets no console window | One of those tests, run the way the panel runs the reader: with no console of its own |
| The pane draws in Claude Code inside Cursor | One person, on an earlier version that showed less |

Not checked by anyone yet:

- the pane as it is now, seen by a person: the DISK and NET lines, the breakdown and the keep-warm
  section;
- the breakdown against Docker Desktop running Linux containers. The automated Windows machine has
  no Linux containers, so the tests there prove only that the pane never waits for Docker and copes
  with no answer;
- the pane opening by itself at session start.

If a figure is wrong or missing on your machine, run the reader by hand, from a clone of this
repository, and read what it reports:

```
python landing-panel/bin/snapshot.py --repo <path to your repository> --no-ci
```

## Limits


- A figure a machine does not report shows as "not available"; no line is left out.
- It needs the kit's `land.sh` from the version that writes the locks it reads.
- One host: the queue lives in `/tmp` on the machine that lands, so the panel shows that machine's train.
- A gate's usual time is the median of its last five runs on this host; until a gate has run once,
  its bar has no scale.
- A train that ended green leaves no gate rows: land.sh deletes a green train's log.

## Test it

```
python3 landing-panel/bin/test_snapshot.py
claude plugin test ./landing-panel
```
