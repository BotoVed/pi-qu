# Changelog

All notable changes to this project will be documented in this file.

## [0.1.12] — 2026-12-06

- No more timeout: a question waits for an answer indefinitely (button, text from
  Telegram or locally in the session). The `answerTimeoutMin` option was removed.

## [0.1.11] — 2026-12-05

- Multiple choice: the 🔄 Сброс / 🚫 Отмена / 🆗 ОК row moved below the option buttons.

## [0.1.10] — 2026-12-05

- The answered message no longer repeats the ℹ️ context line — it keeps the chat name,
  the question, the options and the status line.

## [0.1.9] — 2026-12-05

- Answered state keeps the full question (chat name, context, question, options) for
  button/OK/cancel answers too — previously only the status line remained.

## [0.1.8] — 2026-12-05

- Multiple-choice options show the unchecked ⚫️ circle immediately, not only after the
  first tap.

## [0.1.7] — 2026-12-05

- Keyboard: one column for all questions (the two-column branch for 5+ options is gone;
  the tool accepts at most 4 options).
- Multiple choice: control row on top — 🔄 Сброс (clear toggles), 🚫 Отмена, 🆗 ОК
  (replaces «✔ Готово» at the bottom).

## [0.1.6] — 2026-12-05

- Button layout: fewer than five options stack in a single column; five or more use
  two columns.

## [0.1.5] — 2026-12-05

- Poller generations: `/reload` now hands the poller over to the freshly loaded code
  (generation counter + graceful exit; force takeover from pre-generation pollers).
  Previously the old poller kept serving taps with the old code after a reload.

## [0.1.4] — 2026-12-05

- Multiple-select toggle icons: ⚫️ unchecked, 🔘 checked.

## [0.1.3] — 2026-12-05

- `mirror` config flag (and `/tg-ask-setup mirror off|on`, env `PI_TG_ASK_MIRROR=off`):
  the question tool keeps working locally while Telegram mirroring is suspended — no
  messages sent, no poller start. Token and chat binding are preserved.

## [0.1.2] — 2026-12-05

- README: pi-qu is positioned as the standalone question tool for pi (the harness has no
  built-in one), canonical `pi install npm:pi-qu` install, npm/GitHub/MIT badges.

## [0.1.1] — 2026-12-05

- Setup wizard (`/tg-ask-setup`) now asks the Bot API server right after the token:
  native `https://api.telegram.org` by default, keep the configured custom address,
  or enter another one.

## [0.1.0] — 2026-12-05

First release.

- Override of the pi `question` tool: the question is asked **locally and mirrored
  to Telegram** with inline buttons; the first answer wins, the losing side gets
  "already closed".
- Multiple-select questions: toggle buttons (⚫️ unchecked / 🔘 checked) plus «✔ Готово» in Telegram.
- Free-text custom answers from Telegram (respects the `custom: false` policy:
  text is ignored when custom answers are not allowed).
- Question text includes: session header, the agent's previous message as context,
  the question itself, options and the custom hint.
- After an answer the message keeps the full question text, loses its buttons and
  gains a status line (`✅ Ответ: …`, `✏️ Ответ текстом: …`, `🚫 Отменено`,
  `⏰ Истекло без ответа`).
- Poller singleton with lock + heartbeat (5 s) and stale takeover (20 s);
  strict message filtering — the bot handles **only** question replies, all other
  messages are ignored.
- One-time chat binding on `/start`/`/bind` if no `chatId` is configured;
  rebinding by clearing it.
- Setup commands: `/tg-ask-setup` (token, then Bot API server choice — native
  `https://api.telegram.org` by default or a custom address —, chatId),
  `/pi-qu-setup` (status).
- Config resolution: `PI_TG_ASK_TOKEN` / `PI_TG_ASK_API_BASE` / `PI_TG_ASK_CHAT_ID`
  env vars override `~/.pi/agent/tg-ask.json`.
- Graceful local-only fallback when the config is missing or invalid.
- Diagnostic log: `$AGENT_DIR/tg-ask/tool.log`, last transport error via
  `tgLastError`.

[0.1.12]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.12
[0.1.11]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.11
[0.1.10]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.10
[0.1.9]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.9
[0.1.8]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.8
[0.1.7]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.7
[0.1.6]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.6
[0.1.5]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.5
[0.1.4]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.4
[0.1.3]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.3
[0.1.2]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.2
[0.1.1]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.1

[0.1.0]: https://github.com/BotoVed/pi-qu/releases/tag/v0.1.0
