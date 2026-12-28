# Oh My Pi (omp): the isolated trial (GH-455)

Run on 2026-12-28, macOS on Apple Silicon, omp 19.8.6, AgEnFK 2.2.0-beta.13 plus the GH-455 branch. omp drove real cards in a throwaway `HOME` with its own AgEnFK server, database and git repository. The developer's `~/.omp`, `~/.pi` and board were not used.

## What was checked

| Area | What happened |
|---|---|
| Install | `agenfk integration install omp` put the extension in `~/.omp/agent/extensions/agenfk.ts`, and omp loaded it. |
| Edit with no active card | Refused by the extension; the file did not change. |
| Airlock, outside the sandbox | With an enforcing policy for `omp`, every tool call was refused with `Exit and relaunch it with: agenfk airlock omp`. |
| Airlock, inside | `agenfk airlock omp -p "..."` took a card from TODO to DONE: gatekeeper, edits, tests, a review by an omp subagent, the close commit. |
| Review record | Recorded as client `omp` with the subagent's own session id, not the author's. |
| Usage | 15 turns of the session and its reviewer, charged to the card, step by step. |
| PR registration | A wrong `--model` and `--harness pi` were replaced with the session's own. |
| Logins | A marker planted in omp's login database was not found anywhere in the machine. |
| Extension in the machine | The session could not edit, delete, move or replace it. |

## Gaps found and fixed

- omp ran a reviewer but could not find its session log, so it could not record the review. A refused `agenfk review record` now lists the omp session's helpers, and the workflow rules say where omp keeps them.
- With the policy's read-only home folder, omp stopped at start: it unpacks a library into `~/.omp/natives`. The machine now has its own copy of that folder, in memory.

## Not run live

- The block on direct database access and on `curl` to the server: covered by the extension's tests, for pi and omp.
- Linux with KVM and x64: the image's x64 build is checked by CI only.

## Known limits

- A provider signed in to with omp's `/login` needs its key as an env var in Airlock: the login stays on the host.
- Model roles set in a `--config` overlay are not read by the launcher. Pass `--model`.
- A skill or extension that links into a folder the session may write is left out of the machine, with a warning.

## Running it again

The machine part is a test, run against a saved image:

```bash
docker build -f airlock-image/Dockerfile -t agenfk-airlock-base:dev .
docker save agenfk-airlock-base:dev -o /tmp/airlock.tar
AGENFK_SMOLVM_TESTS=1 AGENFK_AIRLOCK_TEST_IMAGE=/tmp/airlock.tar \
  npx vitest run packages/cli/src/test/airlock-smolvm-runtime.test.ts -t "omp in a real machine"
```

For the whole path, use a short `HOME` outside `/tmp`: Airlock refuses a runtime kept in a folder the session may write, and macOS limits the length of socket paths.
