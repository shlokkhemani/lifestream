# Chat runner

The worker that drives Chat's models: the door spawns it as a child, speaks to it over stdio, one
JSON object a line, and it runs a turn one of three ways: a door model through Pi (OpenRouter, a
custom address, the runner on this Mac, all reached through the door's own completions route), ChatGPT
in Codex (`codex app-server`), Claude in Claude Code (`claude -p`). It also signs in to those two
subscriptions, titles a conversation, and fetches a link `read` asked for. It holds no state of the
person's record: everything it is told and tells back is already hidden text and tool results, and
it holds no hiding, handles, conversation state or keys. What it keeps is warm sessions, in memory.

## Edges

- Imports no package of ours, and nothing imports it. The door spawns `main.mjs`; the door's tests
  spawn `fake.mjs`, the same protocol with scripted turns.
- It reaches the network three ways only: the door's completions route at the address and pass a
  session opened with (`completions`), the door's tool endpoint at the address and pass a Claude
  session opened with (`tool_endpoint`, called by Claude Code itself), and a link the door allowed
  (`fetch_link`), opened through the guard below. The two programs reach their own providers.
- On disk it keeps only Claude Code's two temporary files per conversation (its system prompt and its
  tools' address and pass), in `<machine>/scratch/chat/`, each `0600`, gone when its process ends;
  the folder is emptied when the runner starts. `<machine>` is `LIFESTREAM_MACHINE_DIR`, else the
  platform's (`lib/programs.mjs`, `machineDir`). The programs run from `<machine>/subscriptions/<program>/`
  with their own homes `<machine>/codex/` and `<machine>/claude/`.
- It logs to stderr, one JSON object a line; stdout is the protocol's alone.

## Modules

Plain ES modules, `// @ts-check` and JSDoc types, no bundler.

| Module | Job |
|---|---|
| `main.mjs` | Entry point: stdin's lines to the worker, its messages to stdout, `ready` once listening; stdin's end or `SIGTERM` closes every session and program, then exits |
| `fake.mjs` | The fake runner for the door's tests: `node fake.mjs <script.json> [<heard.jsonl>]`, scripted turns over the same protocol, each message it heard written down |
| `lib/worker.mjs` | The protocol: warm sessions (at most `MOST_LIVE` 12, an idle `LIVE_MS` hour), a turn's start, events, tool calls and end, stop, eviction, titles, sign-in, links |
| `lib/turn.mjs` | What every way shares: the protocol's types, the stream of a turn's text, a failure's shape, the title's prompt |
| `lib/door-model.mjs` | A door model through Pi: Pi Durable with code mode, the door's completions as its one provider, a history fitted to the model's window (`fitted`) |
| `lib/codex.mjs` | Codex's app-server over stdio, and a turn on it: a thread per session, its dynamic tools answered over the protocol |
| `lib/claude.mjs` | Claude Code: a `claude -p` process per session over `stream-json`, its tools on the door's endpoint, sign-in, sign-out, `auth status`, a title |
| `lib/sign-in.mjs` | A subscription's sign-in: the program fetched through the door when absent, Codex's device code, Claude's address and pasted code |
| `lib/programs.mjs` | Where a program's binary and home are, and the machine folder |
| `lib/link.mjs` | A link opened and read into text: every hop's address checked, never this Mac's, its network's or the tailnet's; a page's main text, a PDF's (`unpdf`), a Google Doc's export |
| `lib/door.mjs` | The door client sign-in reads programs through, with the address and pass a `login` names |

## The protocol

Every message is one JSON object on one line, named by `type`.

From the door:

| `type` | Fields | What the runner does |
|---|---|---|
| `run_turn` | `turn_id`, `chat`, `session_key` (`model`, `thinking`, `level`, `receiver`, `epoch`, `clock_id`, `day`), `way` (`door`, `codex`, `claude`), `model_spec` (the model's row: `id`, `model`, `name`, `input`, `thinking`, `context_tokens`), `system_prompt`, `history?`, `question` (`text`, `images`), `tools` (`name`, `description`, `input_schema`), `tool_endpoint?` (`url`, `bearer`), `completions?` (`url`, `bearer`) | Runs the turn on the warm session the chat holds when its way and session key match; otherwise drops that session and opens one from `history`, or, with no `history`, answers `need_history` and starts nothing. A chat whose turn is still running answers `failed` with `reason` `answering` |
| `tool_result` | `turn_id`, `call_id`, `text`, `images`, `error` | Answers that call |
| `stop_turn` | `turn_id` | Stops the turn: it ends `stopped` |
| `evict` | `chat?`, `subscription?` (`chatgpt`, `claude`), `req_id?` | Stops the running turn and drops that chat's session, or every session on that subscription, or, with neither, every session: an `evicted` for each, then `evict_result` once each is closed |
| `title` | `req_id`, `way`, `model_spec`, `question`, `answer`, `completions?` | Asks the model for a title |
| `login` | `req_id`, `action` (`state`, `start`, `code`, `cancel`, `sign_out`), `payload` (`of`, `attempt`, `code`), `door` (`url`, `bearer`) | Runs the sign-in; reads programs through `door` |
| `fetch_link` | `req_id`, `url` | Opens the link and reads it into text; the door has already decided the link is allowed, and hides what comes back |

From the runner:

| `type` | Fields |
|---|---|
| `ready` | `pid`: the runner reads its stdin |
| `turn_event` | `turn_id`, `kind`: `started` (`reused`: the turn runs on a warm session), `message` (a new message of the model's begins), `delta` (`text`), `usage` (`tokens` so far), `script_failed` (`error`, `ms`: a code-mode script failed outside every tool it called), then one end: `done` (`end`: `done` or `stopped`, `model?`, `tokens`) or `failed` (`error`: `login` or `model`, `reason`, `detail`, `subscription?`, `until_ms?`, `tokens`) |
| `tool_call` | `turn_id`, `call_id`, `name`, `args`: a door model's or Codex's call, answered by `tool_result`; a call still open when its turn ends is dropped |
| `need_history` | `turn_id`: no warm session matched; the door sends the same `run_turn` again with `history` |
| `evicted` | `chat`, `why`, `req_id?`: that chat's session is gone, and the passes it opened with may be revoked |
| `evict_result` | `req_id?`, `chats`: every session the `evict` dropped is closed |
| `title_result` | `req_id`, `title` (`null` when the model gave none) |
| `login_result` | `req_id`, `state` (each subscription's `state`, `url`, `code`, `account`, `plan`, `why`), or `refused` and `error` |
| `link_result` | `req_id`, `opened` (`url` it was read at, `type`, `title`, `text`), or `error` |
| `models_changed` | A sign-in finished: the door reads the models again |
| `refused` | `of`, `error`: a message the runner cannot read |

A failure's `reason` is one of `exited` (the program stopped or refused the request), `signed_out`,
`limited` (`until_ms` when the plan resets, when the program says), `unreached`, `toolless`, `busy`
(the provider is), `answering` (the chat's turn before is still running), `credits`, `too_little`,
`downloading` or `other`. Its `detail` is a plain line for the log, at most 300 characters, never
copy for the person: the door words every failure.

A session's passes are the session's, not a turn's. The `run_turn` that opens a session carries the
door's `tool_endpoint` (Claude Code) or `completions` (a door model), each with a pass the door minted
for it; a warm turn need not, and runs on the passes its session opened with. Every drop of a
session sends `evicted` with its `why`, and the door revokes that session's passes when it hears it:
`asked` (an `evict`), `idle` (an hour unused), `crowded` (the thirteenth warm session), `replaced`
(a `run_turn` whose way or session key differs), `ended` (any turn that ends `stopped` or `failed`, or
a program that is gone), `closing` (the runner exits). Only a turn that ends `done` keeps its session
warm.

## Tests

`test/*.mjs`, run as `mcp/`'s are, each driving the worker over its protocol as a child process: the
fake programs in `test/fake/` (`codex.mjs` and `claude.mjs` installed as the subscriptions' programs,
`completions.mjs` as the door's completions route), Claude's tools on a fake tool endpoint
(`test/harness.mjs`). No test reaches a host but loopback; a link is read through an injected fetch.
