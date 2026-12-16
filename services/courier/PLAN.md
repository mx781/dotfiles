# Courier: one Telegram bot for small services (plan)

Status: proposal, 2026-12-16. Nothing is built or installed. "Courier" is a working name.

## Recommendation

Build a small hub directly on the Telegram Bot API (Python, standard library only) and borrow names from existing tools. No existing tool meets all three needs: no public port, questions that survive a restart, and a small footprint.

| Option | Why not |
| --- | --- |
| OpenClaw | Closest: scripts can send messages with buttons, and the Gateway has `question.request` / `question.waitAnswer`. But pending questions live in process memory and are lost on restart, and the request returns no proof of delivery. Whether a question asked by a script, outside an agent session, reaches Telegram is unconfirmed. The shared Gateway token is full operator access; 361 MB package; 100+ security advisories from 2026-06-30 to 2026-11-19. |
| n8n "Send and Wait" | Has approval, free text and a time limit, but answers return over a web address; in-chat buttons need public HTTPS. |
| Home Assistant | Buttons and replies arrive as events; matching, deadlines and storage would still be ours to write. |
| ntfy | Good push, with up to three buttons that can call a URL. Not Telegram, no typed reply, and matching answers to questions would still be ours to build. |
| Apprise, Gotify | No documented way to return a reply to the asking service. |
| MCP "ask a human" servers | Right shape (`notify_human`, `ask_human` with choices and timeout), but the ones found are small (0-19 stars) and mostly quiet for months. |
| Claude Code Telegram channel | For talking to an open Claude session; events arrive only while it is open. Needs its own bot token. |

**Is there a standard?** Not for this. MCP elicitation and A2A `input-required` standardise how an *agent* asks through its *client*; neither covers delivery to a phone, deadlines or restarts. We keep `notify` / `ask` with choices and a timeout, so an MCP wrapper for Claude sessions can be added later without changing services.

**Telegram facts that shape this.** Only one process can read updates per token (a second gets a 409 conflict), hence one hub. Unread updates are kept at most 24 hours. Button data is limited to 64 bytes. Bots see no read receipts: "delivered" means Telegram accepted the message, not that the phone showed it. Private chats can have topics, so one per service is possible later.

## The interface

JSON over HTTP on a Unix socket, `~/.local/state/courier/courier.sock`, plus a `courier` command that wraps it. There is no TCP port. From the laptop: `ssh <server> courier ...`. A container can mount the socket.

| Command | HTTP | Returns |
| --- | --- | --- |
| `courier notify --service S "text"` | `POST /v1/notify` | message id and state |
| `courier ask --service S --key K --choice keep="Keep 8h" --choice purge="Purge now" --timeout 15m "text"` | `POST /v1/ask` | question id, at once |
| `courier result ID [--wait 50s]` | `GET /v1/ask/ID?wait=50` | state, answer, delivered_at, deadline |
| `courier cancel ID` | `DELETE /v1/ask/ID` | state |
| `courier replies --service S --after N` | `GET /v1/replies` | replies to plain notifications |

`--key` makes `ask` repeatable: the same service and key return the same question, so a restarted service neither asks twice nor resets the clock. To ask again on purpose, use a new key. Free text is accepted as well as buttons.

| State | Meaning |
| --- | --- |
| `undelivered` | Telegram has not accepted it (down, no token, not paired). The hub retries; the clock has not started. |
| `pending` | Delivered; waiting for an answer. |
| `answered` | Contains the choice or the text. |
| `expired` | Delivered, deadline passed, **and** reads of Telegram begun after the deadline have emptied the queue (an empty batch) with no answer. |
| `lost` | The hub could not read Telegram for over 23 hours, so an answer may be gone. Ask again. |
| `cancelled` | Withdrawn by the service. |

Only `expired` means "the user did not reply". A "keep" sent during an outage waits at Telegram and is read before the question can expire.

**Routing.** Each button carries the question id. A typed answer must be a Telegram reply to the question; a loose message counts only if exactly one question is open, otherwise the bot asks which one. Messages start with the service name. A late tap gets "already closed". Service names are labels, not security: anything running as your server user can use the socket.

## Worked example: the Vast watchdog

    courier ask --service vast --key "INSTANCE_ID:stopped:SINCE:ROUND" \
      --choice keep="Keep 8h" --choice purge="Purge now" --timeout 15m \
      "Instance 'LABEL' has been stopped for 10 min and still bills for disk. Purging in 15 min."
    courier result q_7f3a --wait 50s
    {"id":"q_7f3a","state":"answered","answer":{"choice":"keep"}}

It checks every minute and keeps its own samples, because `gpu_util` is only a momentary value. A missing sample counts as unknown, not idle. `ROUND` is stored and goes up when a "keep" runs out, a question is `lost`, or an `expired` result is too old to use.

| Seen | Action |
| --- | --- |
| Stopped or exited for 10 min | Ask, 15 min deadline, then purge |
| Running, every GPU sample at most 5% for 2 h (counted from first running) | Same |
| Loading for over 60 min, host offline, or any unrecognised status | Tell only, never purge |
| Credit under $3 or under 12 h at the current rate | Tell only, once a day |

Purge rules:

1. Act only on `purge`, or on `expired` less than 10 minutes old. Any other state, or any error, means no purge.
2. Re-read the instance first: same id and start date, still suspicious. If it recovered or vanished, cancel the question and say so.
3. Destroy that one id, list instances again, and report "gone" or "failed, still billing". Retry failures only after another re-read.
4. Read every page of the instance list (25 per page).
5. Development and tests never stop, change or destroy a real instance; the destroy path runs only against a fake Vast.

## Storage and failures

Each process has its own SQLite file in `~/.local/state/` (directory mode 700): the hub stores questions, message ids, absolute deadlines, answers and the Telegram read position; the watchdog stores samples, "keep until" times and the question key. An answer and the read position are saved in one transaction. A send that times out may appear twice; both copies carry the same question id.

If the server is down, nothing is purged and nobody is warned. Vast's own low-balance email is the independent backup; switch it on.

## Pairing and secrets

`courier pair`, run on the server over ssh, prints a `t.me/BOT?start=CODE` link with a random 128-bit code, valid once for 10 minutes. The first private chat to present it is bound by user id, then pairing closes. Every later message and button tap is checked against that id; strangers are logged and get no answer. Pairing again needs ssh.

| Secret | Place on the server (mode 600, never in git) |
| --- | --- |
| Bot token | `~/.config/courier/courier.env`, `TELEGRAM_BOT_TOKEN=` |
| Vast key | `~/.config/vastwatch/vastwatch.env`, `VAST_API_KEY=` |

Use a new Vast key with `instance_read`, `instance_write` and `user_read` (for credit), made with `vastai create api-key`. `instance_write` can also rent machines; whether it can be narrowed to destroy only is unconfirmed.

## Where it runs

On maks.is (never max.is, which is someone else's) as two processes under your normal user, started by cron each minute behind a lock. Cron brings them back after a crash or reboot and needs no root; a systemd user service would need lingering enabled, and Docker adds little here. The code must run on Python 3.8. No port is opened, and nothing existing changes except two added crontab lines.

    services/courier/
      courier.py  vastwatch.py  install.sh  README.md
      tests/      fake Telegram and Vast servers

## Build steps

1. Hub: storage, sending, reading, pairing, socket and command, tested against a fake Telegram.
2. Watchdog, tested against a fake Vast: no reply then purge, keep, purge now, Telegram down, restart mid-countdown, recovered, vanished, stranger, two open questions.
3. Read-only run of the detection on the real account.
4. Install in watch-only mode. You create the bot, place both secrets and pair.
5. After a real warning has reached your phone, switch purging on.

## Your decisions

| Question | Suggested default |
| --- | --- |
| Purge idle *running* machines too, or only warn? Unsaved work is lost, also if you are asleep. | Purge after 2 h idle plus 15 min, as you described |
| How long does "Keep" last? | 8 hours, then it asks again |
| Move the bot already on the server into this one? | Not now; it keeps its own token |
| Bot name | Yours to choose |

## Sources

Checked 2026-12-16.

- https://core.telegram.org/bots/api
- https://core.telegram.org/bots/features
- https://github.com/tdlib/telegram-bot-api/blob/master/telegram-bot-api/Client.cpp
- https://docs.openclaw.ai/tools/ask-user
- https://docs.openclaw.ai/gateway/tools-invoke-http-api
- https://github.com/openclaw/openclaw/blob/main/src/gateway/question-manager.ts
- https://github.com/openclaw/openclaw/blob/main/src/gateway/server-methods/question.ts
- https://github.com/openclaw/openclaw/security/advisories
- https://registry.npmjs.org/openclaw/latest
- https://docs.ntfy.sh/publish/
- https://github.com/caronc/apprise
- https://github.com/gotify/server
- https://github.com/n8n-io/n8n-docs/blob/main/docs/integrations/builtin/app-nodes/n8n-nodes-base.telegram/message-operations.md
- https://www.home-assistant.io/integrations/telegram_bot/
- https://github.com/startriseio/ping-a-human
- https://github.com/iris-networks/loopgate
- https://code.claude.com/docs/en/channels
- https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
- https://a2a-protocol.org/latest/specification/
- https://docs.vast.ai/api-reference/permissions
- https://docs.vast.ai/api-reference/instances/show-instances
- https://docs.vast.ai/guides/reference/billing
- https://docs.vast.ai/guides/reference/notifications
