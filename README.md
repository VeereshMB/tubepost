# tubepost

Upload and schedule YouTube videos with one request. A small API you run yourself, with your own Google key.

```bash
curl http://localhost:8787/v1/videos \
  -H "Authorization: Bearer $(npm run -s key)" \
  -F video=@my-video.mp4 \
  -F title="My first video" \
  -F madeForKids=false
```

```json
{
  "id": "5a0c…",
  "status": "queued",
  "title": "My first video",
  "publishAt": "2027-01-06T18:00:00.000Z",
  "progress": 0
}
```

The answer comes as soon as the file is received. tubepost then uploads it in the background, as private, and YouTube makes it public at `publishAt`.

- **Three required fields.** Everything else has a default, including the publish time.
- **Uploads that survive.** A lost connection, a restart or a used-up quota continues later, without uploading the same video twice.
- **The whole form.** Thumbnail, captions, playlists, tags, category, language and AI disclosure.
- **Mistakes found early.** Problems in the request are all reported at once, before anything goes to YouTube.
- **Yours only.** No hosted service and no account. The server listens only on your computer unless you change that.

## Quick start

You need Node.js 22.13 or newer (or [Docker](docs/docker.md)).

1. Get it:

   ```bash
   git clone https://github.com/VeereshMB/tubepost.git && cd tubepost && npm install
   ```

2. Create your own Google key, once, in about 20 minutes: [docs/google-setup.md](docs/google-setup.md). Then sign in:

   ```bash
   npm run auth
   ```

3. Start it:

   ```bash
   npm start
   ```

4. Send the request above from a second terminal in the same folder, or try it in the browser at http://localhost:8787/docs. `npm run -s key` shows the API key.

## Upload fields

Send `POST /v1/videos` as `multipart/form-data`.

| Field | Required | Default |
|---|---|---|
| `video` | **yes** | the video file |
| `title` | **yes** | up to 100 characters |
| `madeForKids` | **yes** | `true` or `false`. YouTube asks for this by law, so tubepost doesn't guess it |
| `description` | | empty; up to 5,000 characters |
| `tags` | | none; separated by commas, 500 characters in total |
| `visibility` | | `schedule`; or `private`, `unlisted`, `public` |
| `publishAt` | | the next free slot: 18:00, at least 24 hours away |
| `timezone` | | server setting (UTC); used for `publishAt` and the default slot |
| `category` | | server setting (People & Blogs); a name or number from `GET /v1/categories` |
| `language` | | server setting (not set); such as `en`. Needed with `captions` |
| `thumbnail` | | none; JPEG or PNG |
| `captions` | | none; `.srt`, `.vtt` or `.sbv` |
| `playlists` | | none; a name or id. Repeat the field for more than one |
| `createPlaylists` | | `false`; `true` creates missing playlists, as public |
| `notifySubscribers` | | `true` |
| `containsSyntheticMedia` | | not declared; `true` for realistic content that is altered or made with AI |

`publishAt` can be `2027-01-05T18:00` (in the timezone) or have its own offset, `2027-01-05T18:00:00+05:30`. Times in the past are refused, because YouTube would publish the video immediately.

A request with everything:

```bash
curl http://localhost:8787/v1/videos \
  -H "Authorization: Bearer $(npm run -s key)" \
  -H "Idempotency-Key: episode-12" \
  -F video=@episode-12.mp4 \
  -F thumbnail=@episode-12.jpg \
  -F captions=@episode-12.srt \
  -F title="Episode 12" \
  -F "description=<episode-12.txt" \
  -F tags="history,science" \
  -F category=Education \
  -F language=en \
  -F playlists="Season 1" \
  -F playlists="All episodes" \
  -F publishAt=2027-01-05T18:00 \
  -F timezone=Asia/Kolkata \
  -F madeForKids=false \
  -F containsSyntheticMedia=false
```

With an `Idempotency-Key`, sending the same request again returns the first job instead of uploading a second time.

## Endpoints

| | |
|---|---|
| `POST /v1/videos` | upload a video |
| `GET /v1/jobs` | list jobs; `?status=failed&limit=20&offset=0` |
| `GET /v1/jobs/{id}` | status, progress, link, error and warnings |
| `POST /v1/jobs/{id}/retry` | try a failed or waiting job now; can take a new `{"publishAt": "…"}` |
| `DELETE /v1/jobs/{id}` | cancel a job that isn't on YouTube yet |
| `GET /v1/categories` | category names and numbers |
| `GET /v1/channel` | the channel you are signed in to |
| `GET /health` | is it running (no key needed) |
| `GET /docs` | interactive documentation (no key needed) |

| Job status | Meaning |
|---|---|
| `queued` | waiting for its turn; videos go up one at a time |
| `uploading` | being sent to YouTube |
| `finishing` | adding thumbnail, captions and playlists |
| `processing` | uploaded; YouTube is processing it |
| `waiting` | stopped by quota, sign-in or connection; `nextTryAt` says when it continues by itself |
| `done` | finished. Look at `warnings`: a refused thumbnail doesn't fail the job |
| `failed` | needs you; see `error`, then retry |
| `cancelled` | cancelled |

## More

- [Google setup](docs/google-setup.md)
- [Settings](docs/configuration.md): default schedule, timezone, port and more
- [Docker](docs/docker.md)

## Limits

- YouTube allows 100 API uploads a day by default, plus 10,000 units for everything else. A thumbnail costs 50 units, captions 400 and each playlist 50. See [YouTube's quota page](https://developers.google.com/youtube/v3/determine_quota_cost).
- After a video is on YouTube, change or delete it in YouTube Studio. tubepost has no code to edit or delete videos.
- One server uploads to one channel.
- Used so far on macOS. The tests also run on Linux; Windows is untested.

## Security

The Google key, sign-in and API key are stored in `~/.config/tubepost`, outside the project, readable only by you. You can remove tubepost's access at any time at https://myaccount.google.com/permissions.

Anyone with the API key can upload to your channel. tubepost speaks plain HTTP, so if other computers need to reach it, put it behind a proxy with HTTPS.

## Development

```bash
npm test
```

The tests run against a fake YouTube on your computer, including dropped connections, restarts, used-up quota and rejected videos. Nothing is uploaded.

## License

[MIT](LICENSE). Not affiliated with YouTube or Google.
