# Audio clues

Two short tones tell you from across the room whether the agent needs you, before you look at
the screen. `/clue` manages them; this is the full trigger, settings and player reference.

Overview: [README — Highlights](../README.md#highlights).

## What plays

- **Attention** — fires the moment a **user-wait tool call** starts, i.e. a tool that blocks on
  human feedback. The trigger list is the **global** `little_coder.concurrency_user_wait_tools`
  setting, the same single source of truth the concurrency extension uses for slot release, so
  the cue and the slot behaviour can never disagree. The default is `ask_user`,
  `plannotator_submit_plan` and `dangerous_tool`; setting the list to `[]` silences this cue by
  design.
- **Done** — a softer tone when a run fully settles: exactly once per request, on every exit
  path (success, error, or abort).

TUI only. Headless web-UI children, `--print` / JSON runs, and subagents play nothing — there is
no terminal to ring.

## Commands

- `/clue` — status: the effective `enabled` flag and the resolved player.
- `/clue on` / `/clue off` — toggle, persisted to the **global** settings file. A trusted
  project-scope `little_coder.audio_clues` still wins over the global value.
- `/clue test` — plays the attention cue, then the done cue. It ignores `enabled`, so it doubles
  as a check that your player actually works.

## Settings

`little_coder.audio_clues` in `~/.pi/agent/settings.json`:

| Key                 | Meaning                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `enabled`           | Master switch, default `true`.                                           |
| `attention_command` | Player for the attention cue; unset uses the per-OS default.             |
| `done_command`      | Player for the done cue; unset uses the per-OS default.                  |
| `bell`              | How the tone relates to the terminal bell — see below. Default `"only"`. |

Custom commands are **whitespace-tokenized and run without a shell**, so quoted arguments
containing spaces are not representable.

## Players and failure behaviour

- macOS: `afplay` with the Hero / Glass system sounds.
- Linux: `paplay` with the freedesktop `alarm` / `ding` files — and on minimal boxes that
  lack them (WSL2, Debian slim) a tone synthesized on the fly.
- Windows: the PowerShell console beep.

A missing player or missing sound file **fails silently**: audio never blocks or delays a run.

## The `bell` setting

How the terminal bell (BEL) relates to the audio player:

- `"only"` _(default)_ — BEL replaces the player, so there is no tone of our own. This is what a
  host terminal's visual indicator reacts to (Windows Terminal's tab bell icon is driven by BEL,
  not by audio).
- `"both"` — the player plays and BEL is written alongside it.
- `"off"` — audio only, no BEL.

The bell needs a TTY: off-TTY, `"only"` falls back to the player, and the two are never played
alongside each other except under `"both"`.

`pi-notify` (ferologics) remains an optional complement for terminal notification banners.
