# Settings

Everything is optional. Set environment variables, or copy `.env.example` to `.env` in the folder you start tubepost from. Restart after a change.

| Variable | Default | Meaning |
|---|---|---|
| `TUBEPOST_TIMEZONE` | `UTC` | timezone for publish times, such as `Asia/Kolkata` |
| `TUBEPOST_PUBLISH_TIMES` | `18:00` | daily slots, separated by commas: `09:00,18:00` |
| `TUBEPOST_EVERY_DAYS` | `1` | `1` = every day, `2` = every second day |
| `TUBEPOST_MIN_HOURS_AHEAD` | `24` | how far away a default slot must be, so you have time to check the video |
| `TUBEPOST_CATEGORY` | `People & Blogs` | category name or number |
| `TUBEPOST_LANGUAGE` | not set | language of your videos, such as `en` |
| `TUBEPOST_HOST` | `127.0.0.1` | address to listen on; the default is reachable only from this computer |
| `TUBEPOST_PORT` | `8787` | port |
| `TUBEPOST_MAX_FILE_GB` | `20` | largest file accepted (YouTube allows 256) |
| `TUBEPOST_API_KEY` | made on first use | your own API key, at least 16 characters |
| `TUBEPOST_HOME` | `~/.config/tubepost` | folder for keys, jobs and videos waiting for upload |

## The default schedule

A request with `visibility=schedule` (the default) and no `publishAt` gets the first slot that is

1. at least `TUBEPOST_MIN_HOURS_AHEAD` away,
2. not used by another tubepost job, and
3. at least `TUBEPOST_EVERY_DAYS` from every other day in use.

tubepost only knows its own jobs, not videos you scheduled elsewhere.

If the server was off and a default slot passed before the upload, the video moves to the next free slot. If you chose the time yourself, the job fails and asks for a new one.

## Disk space

A video stays in `TUBEPOST_HOME/uploads` until YouTube has processed it, then the copy is deleted. Failed jobs keep theirs for a retry; cancel the job to delete it, if the video isn't on YouTube yet.
