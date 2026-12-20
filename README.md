# Scheduled Messages

Schedule a message in a Hermes chat for the time you choose.
Useful when your credits run out mid-task: schedule "continue where you left off" for
when they reset, and go to sleep.

Made by **Sadegh Valian**.

![Scheduled Messages cover](docs/cover.png)

![Scheduled Messages panel](docs/preview-english.png)

## How it works

1. Open a chat and click the clock button next to **Send**.
2. Write the message, pick a time (or a quick preset), and press **Schedule**.
3. At that time Hermes resumes the chat with your message, exactly as if you had typed it.
   The reply lands in the same chat.

Each message is a one-shot, no-agent **Hermes cron job**. The job itself makes no model
call; the only model call is the turn your message starts, in your own chat.

**Optional retry** is off by default. If enabled, up to three retries are scheduled
30 minutes apart only when the operating system cannot start the Hermes process due
to temporary resource exhaustion. Once the process starts, any failure, including a
rate limit or timeout, is considered ambiguous and is never retried automatically.
Check the chat before deciding what to do: some actions may already have run.
One-shot scheduling is not an exactly-once delivery guarantee.

## Install

```bash
hermes plugins install https://github.com/sadeghvalian/hermes-scheduled-messages
hermes plugins enable scheduled-messages
```

Then restart the gateway once (the backend routes load at startup), and in the desktop
app open **Capabilities → Plugins**, press **Rescan** and switch **Scheduled Messages** on.

## What this plugin does on your machine (disclosure)

- **Creates Hermes cron jobs**: one one-shot, no-agent job per scheduled message
  (and one per retry). They show up in your Scheduled jobs list and remove themselves
  after running. Cancelling a message removes its job.
- **Writes files outside its data folder**: Hermes cron only runs scripts from
  `$HERMES_HOME/scripts/`, so the plugin keeps a shared runner and a one-line stub per
  message in `$HERMES_HOME/scripts/scheduled-messages/`. Messages and their send logs
  live in `$HERMES_HOME/plugin-data/scheduled-messages/`.
- **Runs `hermes chat` in the background**: at the scheduled time it runs
  `hermes chat --resume <chat> --query-file <message> -Q` as a detached process, with your
  normal approval settings (never `--yolo`). With nobody at the keyboard, any step that
  needs your approval is declined, as in any unattended run.
- **No network calls** of its own, **no credentials** read or stored, no telemetry.

## Limits

- The Hermes gateway must be running at the scheduled time. If the machine was off, the
  message may run when the gateway comes back, subject to cron catch-up settings.
- A chat that is open in the app may need a refresh to show the new turn.
- Scheduling needs an existing chat: send the first message before scheduling.

## License

MIT © Sadegh Valian
