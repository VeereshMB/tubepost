/**
 * Google sign-in for a desktop app (browser + 127.0.0.1 + PKCE), and the key that protects this API.
 * All of it lives in the tubepost home folder, readable only by you.
 */
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** the one scope that covers video, thumbnail, captions and playlists */
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

/** The sign-in is missing or no longer works; a person has to run auth */
export class SignInError extends Error {}

const save = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, {mode: 0o600});
  fs.renameSync(tmp, file);
};

export const apiKeyFile = (home: string) => path.join(home, 'api-key');
/** The key from the settings, or one made on first use */
export const apiKey = (home: string, configured?: string) => {
  if (configured) return configured;
  const file = apiKeyFile(home);
  if (!fs.existsSync(file)) save(file, `${crypto.randomBytes(32).toString('base64url')}\n`);
  const key = fs.readFileSync(file, 'utf8').trim();
  if (key.length < 16) throw new Error(`${file} must hold a key of at least 16 characters. Delete the file to get a new one.`);
  return key;
};

const client = (home: string): {client_id: string; client_secret: string} => {
  const file = path.join(home, 'client_secret.json');
  if (!fs.existsSync(file)) throw new SignInError(`Google key not found. Follow docs/google-setup.md, then save it as ${file}`);
  const j = JSON.parse(fs.readFileSync(file, 'utf8')).installed;
  if (!j?.client_id) throw new SignInError(`${file} is not a "Desktop app" key. Create an OAuth client of type Desktop app.`);
  try { fs.chmodSync(file, 0o600); } catch { /* a read-only or shared folder; the key still works */ }
  return j;
};

const tokenCall = async (home: string, params: Record<string, string>) => {
  const c = client(home);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({client_id: c.client_id, client_secret: c.client_secret, ...params}),
    signal: AbortSignal.timeout(30e3),
  });
  if (r.status >= 500) throw new Error(`Google sign-in is not available right now (HTTP ${r.status})`);
  const j = await r.json() as {access_token: string; expires_in: number; refresh_token?: string; error?: string; error_description?: string};
  if (r.ok) return j;
  if (j.error === 'invalid_grant') throw new SignInError('The Google sign-in has expired. Run "tubepost auth" again. Google does this every 7 days while the app is in Testing (see docs/google-setup.md).');
  throw new SignInError(`Google sign-in failed: ${j.error_description ?? j.error}`);
};

const tokenFile = (home: string) => path.join(home, 'token.json');

export const signIn = async (home: string, {host = '127.0.0.1', port = 0} = {}) => {
  const {client_id} = client(home);
  const verifier = crypto.randomBytes(48).toString('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  const server = http.createServer();
  await new Promise<void>((ok, no) => { server.once('error', no); server.listen(port, host, ok); });
  const redirect_uri = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id, redirect_uri, state, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent select_account',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })}`;
  console.log(`\nOpen this link in a browser on this computer and choose the account and channel to upload to:\n\n${url}\n`);
  if (process.platform === 'darwin') spawn('open', [url], {stdio: 'ignore', detached: true}).on('error', () => {}).unref();
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await new Promise<string>((ok, no) => {
      timer = setTimeout(() => no(new Error('No sign-in within 10 minutes.')), 600e3);
      server.on('request', (req, res) => {
        const q = new URL(req.url ?? '/', redirect_uri).searchParams;
        if (q.get('state') !== state) return void res.writeHead(404).end();
        res.writeHead(200, {'content-type': 'text/plain; charset=utf-8', connection: 'close'}).end('Done. You can close this tab and go back to the terminal.');
        const c = q.get('code');
        if (c) ok(c); else no(new Error(`Google said: ${q.get('error')}`));
      });
    });
    const t = await tokenCall(home, {grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri});
    if (!t.refresh_token) throw new Error('Google sent no long-term sign-in. Run auth again.');
    save(tokenFile(home), JSON.stringify({refresh_token: t.refresh_token}));
  } finally {
    clearTimeout(timer);
    server.close();
  }
};

export type GetToken = (fresh?: boolean) => Promise<string>;
/** Gives a valid access token. Reads the sign-in each time, so a new "auth" works without a restart. */
export const tokenSource = (home: string): GetToken => {
  let token = '', until = 0, from = '';
  return async (fresh) => {
    if (!fs.existsSync(tokenFile(home))) throw new SignInError('Not signed in to YouTube. Run "tubepost auth" first.');
    const {refresh_token} = JSON.parse(fs.readFileSync(tokenFile(home), 'utf8')) as {refresh_token: string};
    if (fresh || Date.now() > until || from !== refresh_token) {
      const t = await tokenCall(home, {grant_type: 'refresh_token', refresh_token});
      token = t.access_token;
      until = Date.now() + (t.expires_in - 120) * 1000;
      from = refresh_token;
    }
    return token;
  };
};
