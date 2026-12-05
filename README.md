# pi-qu — Telegram mirror for the pi `question` tool

A [pi](https://github.com/earendil-works/pi-coding-agent) package that mirrors every
`question`-tool dialog to Telegram. Questions asked in **any** pi session (any chat/window)
are sent to your Telegram chat as a message with inline buttons; you answer from Telegram,
from the session UI where the question was asked, or cancel from either side. **First answer wins.**

```
Agent (any pi session) ──ask──▶ pi-qu ──▶ Telegram (QuestionBot, inline buttons)
                                 │
   local TUI dialog ◀──race─── answer from either side, the other one is closed
```

## Highlights

- **Universal override** — the package re-registers the `question` tool (last registration
  wins), so it works in every session where the package is loaded, regardless of which
  window/chat asked.
- **Context is preserved** — the message includes the session name, the question, the last
  assistant message (the "why"), the options with descriptions, and an ✏️ note when a free-text
  answer is allowed.
- **Answers: buttons and text** — tap options (single or multiple with toggle + «Готово»),
  or just type a free-text answer in the bot chat (when the question allows custom answers).
- **Chat (re)binding** — `/start` or `/bind` in the bot chat binds it as the target
  (rebinding works the same way at any time). If `chatId` is preconfigured in the config,
  the binding message confirms it.
- **Strict message policy** — the bot is a Q&A relay only: messages that are not `/start`,
  `/bind` or an answer to a pending question are ignored.
- **Singleton poller** — one long-poll worker per machine (file lock + heartbeat in
  `$AGENT_DIR/tg-ask/poller.lock`); every other process just waits for its answer file.
- **Graceful fallback** — no token configured, send failure, or poller dead → the tool
  falls back to the local dialog only. Setting `PI_QU_DISABLE=1` disables the package.
- **Timeouts** — each question expires after `answerTimeoutMin` (default 30) and reports
  the expiry to the agent.

## Install

```bash
pi install <path-to-this-repo>   # or add it to "packages" in ~/.pi/agent/settings.json
```

If you use **@janvitos/pi-plan-build**, disable its own question tool so pi-qu can take
over the `question` name (pi resolves same-name tools "first registered wins", and package
load order is not guaranteed):

```bash
# ~/.pi/agent/pi-plan-build.json
{ "questionTool": false }
```

Then run `pi` and execute the command:

```
/tg-ask-setup
```

It asks for a BotFather token, the Bot API base (default `https://api.telegram.org`;
a self-hosted Bot API server works too) and the chat id (leave empty to bind it later
with `/start`), and saves `~/.pi/agent/tg-ask.json`:

```json
{ "token": "123456:ABC…", "apiBase": "https://api.telegram.org", "chatId": "181403158" }
```

Environment overrides (highest priority): `PI_TG_ASK_TOKEN`, `PI_TG_ASK_APIBASE`,
`PI_TG_ASK_CHAT_ID`.

## How answering works

| Where            | How                                                                 |
| ---------------- | ------------------------------------------------------------------- |
| Session UI       | the standard pi question dialog (options, custom, Esc to cancel)     |
| Telegram         | inline buttons; free text = custom answer; «Отмена» cancels          |

The Telegram message follows the format:

```
✳️ <session name>:
ℹ️ <the agent's previous message — the context behind the question>

▶️ <question text>
• 1. option — description
• 2. …
```

When the question allows multiple selection, buttons toggle and «Готово» submits.
After an answer the message keeps the full question text, loses its buttons and
gains a status line: `✅ Ответ: <choice>` (or `✏️ Ответ текстом: …`,
`🚫 Отменено`, `⏰ Истекло без ответа`).

## Development

```bash
npm install
npm test            # unit tests (node --test, extensions/lib.test.ts)
npx tsc -p tsconfig.json   # strict typecheck
```

State lives in `$AGENT_DIR/tg-ask/`: `pending/*.json` (questions waiting for an answer),
`answers/*.json` (resolved answers), `poller.lock`, `poller.log`.

## License

MIT
