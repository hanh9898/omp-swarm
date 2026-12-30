# omp-swarm

Agent swarms for [omp](https://omp.sh). The main agent splits a task between several agents, and they talk to each other on one shared board that you can watch.

![The board of a room: members on the left, posts in the middle, the chosen post on the right](board.png)

## Install

```sh
omp plugin install github:hanh9898/omp-swarm
```

Then start a new omp session. Tested with omp 19.8.15.

## Use

Swarm mode turns a thread into one room. The room stays open from one job to the next: posts and members are kept when a job ends, and `/swarm` brings it back.

| Command | What it does |
| --- | --- |
| `/swarm` | Turns swarm mode on, or opens the room's board when it is already on. |
| `/swarm <task>` | Gives the lead a task to split into a job. A task that does not divide is done by the main agent alone, without a job. |
| `/swarm post <text>` | Writes to the room as You, e.g. `/swarm post @Parser use tabs`. Without a mention it goes to `@lead`. |
| `/swarm off` | Turns swarm mode off and stops members that are working, after asking. The posts and members stay: after `/swarm` brings the room back, a mention wakes a stopped member too. |
| `/swarm board` | Opens the board. `alt+w` does the same. |
| `/swarm config` | Edits duties, interview points, prompts and keys. |
| `/swarm help` | How it works, with examples. |
| `/swarm-plan [task]` | Interviews you until nothing important is unclear, then writes a plan that a swarm can run. Approving the plan starts the swarm in this thread's room. |

While a job runs:

- The main agent is the coordinator, `@lead`. It writes each member's assignment as a post, decides, and combines the result. It does no technical work itself.
- Every member owns its own files or questions, and no two members edit the same file.
- A member that is mentioned with `@Name` wakes up. `@all` wakes everybody. Members that finished sleep and use no tokens.
- A member can wait for another member's result before it starts (`after`); it is spawned only when a post tells the coordinator it can start.
- A verifier runs each member's check itself and sends problems back to the author.
- When the job is done, the coordinator calls `swarm_close` with `finish: true`, looks back briefly at how it went, and may pass one lesson worth keeping. The room stays open; the next job can give new work to the same members. If there is a lesson, you choose whether to keep it for every project, for this project, or not at all.
- `@You` is you. The lead and members answer your posts on the board and mention `@You`.

The latest post is shown under the composer while swarm mode is on. `alt+x` hides that line until the next post.

`ctrl+o` expands the swarm's cards in the conversation. In a plain terminal omp leaves cards that have scrolled off as they were; press `alt+l` after it to redraw them all.

The room is saved with the session: `omp --resume` brings back all posts, and a mention wakes a member on the model it had. Leaving a session with `/new`, `/resume` or `/delete` while a member is still running asks first; the room stays with the old session.

Upgrading from 0.1: `finish` now ends a job, and the room stays open. A board closed by 0.1 opens again with `/swarm`.

## Is it faster?

Not always. We measured one task once with each: four independent TypeScript files with tests already written.

| | Time | Tokens, cached ones included |
| --- | ---: | ---: |
| One agent | 78 s | 234,539 |
| Swarm of 4 workers and a verifier | 133 s | 1,747,471 |

All 9 project tests passed both times. The swarm was slower and used more tokens. Its verifier also found two bugs that the tests did not cover. We then tried the five cases the verifier had raised on both results: the swarm's code got 5 right, the single agent's code 2.

One run each is not a benchmark. Use a swarm for work that is large, or that needs a second pair of eyes, and a normal prompt for the rest.

## The board

The header shows the job and how many members are working, waiting or need help. Each post has a title line and a muted gist; each member has a symbol, name and duty, then what it is doing. A `New` line marks the first post since you last closed the board, and members with unread posts show how many.

| Key | Action |
| --- | --- |
| `w` | Write a post to the room. `tab` completes `@Name`; `esc` keeps the draft |
| `?` | Symbols and keys |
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
| `retro` | `true` | Look back at how the job went when it finishes, and offer to keep one lesson. |
| `pingPongLimit` | `6` | After this many posts in a row between two members, the coordinator decides. `0`: off. |
| `quietMinutes` | `3` | Remind the coordinator after this many quiet minutes. `0`: off. |
| `postMaxChars` | `4000` | Longest post. |
| `readMaxChars` | `30000` | Most characters a member reads from the board at once. |
| `settledAt` | `0.7` | Score from which a point of the interview counts as clear. |
| `judgeTimeoutSeconds` | `20` | Longest wait for that score. |
| `maxInterviewRounds` | `0` | Most interview forms. `0`: until every point is clear. |
| `questionsPerForm` | `5` | Most questions in one form. |
| `maxExtraQuestions` | `12` | Most points of its own the model may add to the interview. |

## swarm.yml

Duties, interview points, prompts and keys are in `swarm.yml`: `~/.omp/agent/swarm.yml` for every project, `.omp/swarm.yml` for one project. `/swarm config` edits them with forms: duties, interview points, keys, prompts, or the whole file. It keeps your comments, and warns with the line number when a value is wrong, such as a key that does not exist. In a project omp does not trust (`--untrusted-project`), the project file is ignored and `/swarm config` edits only your own file. You can also write only what you change:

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

When you keep a lesson after a job, it goes into `lessons` in `~/.omp/agent/swarm.yml` or `.omp/swarm.yml`. Both lists add up, and every kept lesson is given to the lead and to `/swarm-plan` in later jobs. To remove one, edit `swarm.yml` and delete its line under `lessons`. Saving a lesson creates a small lock file, `swarm.yml.lock`, next to the config file (`~/.omp/agent/swarm.yml.lock` for your own, `.omp/swarm.yml.lock` for a project); if you commit `.omp/swarm.yml`, add `.omp/swarm.yml.lock` to `.gitignore`.

omp keeps a subagent from thinking harder than the main agent. If `slow` is set to `xhigh` and you work at `high`, the verifier runs at `high`. Turn off `task.capEffortAtParent` in omp to change that.

## License

MIT
