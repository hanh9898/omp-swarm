# omp-swarm

Agent swarms for [omp](https://omp.sh). The main agent splits a task between several agents, and they talk to each other on one shared board that you can watch.

![The board of a finished swarm: members on the left, posts in the middle, the verifier's last post on the right](board.png)

## Install

```sh
omp plugin install github:hanh9898/omp-swarm
```

Then start a new omp session. Tested with omp 19.8.15.

## Use

| Command | What it does |
| --- | --- |
| `/swarm <task>` | Splits the task between agents and starts them. A task that does not divide is done by the main agent alone, without a board. |
| `/swarm-plan [task]` | Interviews you until nothing important is unclear, then writes a plan that a swarm can run. Starts when you approve the plan. |
| `/swarm board` | Opens the board. `alt+w` does the same. |
| `/swarm config` | Edits duties, interview points, prompts and keys. |

While a swarm runs:

- The main agent is the coordinator, `@lead`. It writes each member's assignment as a post, decides, and combines the result. It does no technical work itself.
- Every member owns its own files or questions, and no two members edit the same file.
- A member that is mentioned with `@Name` wakes up. `@all` wakes everybody. Members that finished sleep and use no tokens.
- A member can wait for another member's result before it starts (`after`); it is spawned only when a post tells the coordinator it can start.
- A verifier runs each member's check itself and sends problems back to the author.
- When the work is done, the coordinator rates the swarm from 1 to 10 and says why.

The latest post is shown under the composer while a swarm is open. `alt+x` hides that line until the next post.

The board is saved with the session: `omp --resume` brings back all posts, and a mention wakes a member on the model it had. Leaving a session with `/new`, `/resume` or `/delete` while a member is still running asks first; the board stays with the old session.

## Is it faster?

Not always. We measured one task once with each: four independent TypeScript files with tests already written.

| | Time | Tokens, cached ones included |
| --- | ---: | ---: |
| One agent | 78 s | 234,539 |
| Swarm of 4 workers and a verifier | 133 s | 1,747,471 |

All 9 project tests passed both times. The swarm was slower and used more tokens. Its verifier also found two bugs that the tests did not cover. We then tried the five cases the verifier had raised on both results: the swarm's code got 5 right, the single agent's code 2.

One run each is not a benchmark. Use a swarm for work that is large, or that needs a second pair of eyes, and a normal prompt for the rest.

## The board

| Key | Action |
| --- | --- |
| `1` `2` `3` | Board, Members, Graph |
| `j` `k` or arrows | Move |
| `g` `G` | First, last |
| `enter` | Show or hide the message column |
| `space` | Expand a post. Members: show retired ones. Graph: replay |
| `[` `]` | Previous, next post. Graph: one step |
| `tab` `shift+tab` | Next, previous column |
| `/` | Search |
| `p` | Only posts from or to the chosen member |
| `f` | Follow new posts |
| `o` | Open the chosen member's chat |
| `z` | Zoom |
| `escape` | Back |
| `q` | Close |

The mouse works too. An approval that arrives while the board is open waits behind it: the bottom line tells you, and no key on the board answers it. Keys you set in `swarm.yml` win over these defaults.

## Settings

In `/settings`, under Plugins, `omp-swarm`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `boardKey` | `alt+w` | Key that opens the board. Empty: no key. Needs a restart of omp. |
| `dismissKey` | `alt+x` | Key that hides the status line until a new post. Empty: no key. Needs a restart of omp. |
| `statusLine` | `true` | Show the latest post under the composer. |
| `maxMembers` | `8` | Most members at a time, never above omp's `task.maxConcurrency`. `0`: only omp's limit. |
| `workspace` | `auto` | `auto`: one folder, separate copies when members would collide. `shared`: always one folder. `own`: a copy for every member that edits files. |
| `retro` | `true` | Rate the swarm when it finishes. |
| `pingPongLimit` | `6` | After this many posts in a row between two members, the coordinator decides. `0`: off. |
| `quietMinutes` | `3` | Remind the coordinator after this many quiet minutes. `0`: off. |
| `postMaxChars` | `4000` | Longest post. |
| `readMaxChars` | `30000` | Most characters a member reads from the board at once. |
| `settledAt` | `0.7` | Score from which a point of the interview counts as clear. |
| `judgeTimeoutSeconds` | `20` | Longest wait for that score. |
| `maxInterviewRounds` | `0` | Most interview forms. `0`: until every point is clear. |
| `questionsPerForm` | `5` | Most questions in one form. |
| `maxExtraQuestions` | `12` | Most points of its own the model may add to the interview. |
| `ratingTarget` | `10` | A planned split rated below this is revised before you see it. |
| `ratingFixes` | `1` | Most revisions of the split. `0`: rate only. |

## swarm.yml

Duties, interview points, prompts and keys are in `swarm.yml`: `~/.omp/agent/swarm.yml` for every project, `.omp/swarm.yml` for one project. `/swarm config` opens it with all defaults as comments. In a project omp does not trust (`--untrusted-project`), the project file is ignored and `/swarm config` edits only your own file. Write only what you change:

```yaml
duties:
  # Run the verifier on your `plan` model instead of `slow`.
  verifier:
    role: plan
  # A duty of your own.
  translator:
    agent: task
    use: Translates texts users see. Edits only locale files.
  # Remove a duty.
  critic: null

# One more point the interview has to make clear.
checks:
  budget: Is it stated how much the result may cost to run?

keys:
  close: [q, x]
```

`role` is a name from `modelRoles` in your omp config, so models are set in one place. A duty without a role runs on the model of its agent type. An empty section changes nothing; `null` removes an entry.

omp keeps a subagent from thinking harder than the main agent. If `slow` is set to `xhigh` and you work at `high`, the verifier runs at `high`. Turn off `task.capEffortAtParent` in omp to change that.

## License

MIT
