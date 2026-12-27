# Docker

1. Do steps 1 to 4 and 6 of the [Google setup](google-setup.md). In step 5, save the key in this project instead:

   ```bash
   mkdir -p data && mv ~/Downloads/client_secret_*.json data/client_secret.json
   ```

2. Sign in. Open the link it shows in a browser on the same computer:

   ```bash
   docker compose run --rm -p 127.0.0.1:8788:8788 tubepost auth --port 8788
   ```

3. Start it:

   ```bash
   docker compose up -d
   ```

4. Show the API key:

   ```bash
   docker compose exec tubepost node dist/src/cli.js key
   ```

Everything is kept in `data/`, which git ignores. On Linux the container runs as user 1000; if your user has another number, run `sudo chown -R 1000 data`.

**On a remote server?** Google's sign-in has to return to the computer the browser runs on. Sign in on your own computer, then copy `client_secret.json` and `token.json` to the server's `data/` folder.
