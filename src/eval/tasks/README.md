# Evaluation tasks

A task is the unit an evaluation run executes. The format is described by
`src/eval/task.ts`; this file is the short version.

```
<name>/
  task.json   metadata: verify command, limits, time box, unattended
              declaration, expectations
  task.md     the description the root agent is given
  script.md   optional: the prompt the scripted test agent is given; it is
              only used by the test seam, never by a real run
  fixture/    a self-contained repository, copied clean for every run
```

The fixture ships without a `.git` directory. Every run copies it into a
temporary workspace, initialises a repository with a fixed identity and date,
and commits the fixture. Two runs of the same task therefore start with a
clean `git status` on the same commit.

The fixture must not need a network install, and the verification command
must use only what the machine already has (A-34). Here that is `node`, which
runs the plain `.mjs` files of the fixtures.

`task.json` fields:

| Field          | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| `title`        | the name shown to a person; the directory name when absent          |
| `verify`       | `{ command, args }`, run in the clean copy after the turn           |
| `limits`       | a subset of the session limits, on top of the defaults              |
| `timeBoxMs`    | how long the turn (and the verification) may take                   |
| `unattended`   | `{ enabled, network, note }`; `network` is `none` unless declared   |
| `expectations` | what the run should show, in words; assertions arrive in S-10       |

Test seam: `wagvobot eval run --task <name> --driver scripted` uses
`script.md` and the in-process scripted agent, while `--driver fake-agent`
runs the repository's fake agent as a real ACP subprocess. Neither is a
default path; the default is the real Codex driver.
