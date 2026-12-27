#!/usr/bin/env node
import fs from 'node:fs';
import {apiKey, apiKeyFile, signIn, tokenSource} from './auth.js';
import {loadConfig, loadEnvFile} from './config.js';
import {Jobs} from './jobs.js';
import {createServer} from './server.js';
import {createWorker} from './worker.js';
import {createYouTube} from './youtube.js';

const HELP = `tubepost: upload and schedule YouTube videos with one request

  tubepost auth [--port 8788]   sign in to YouTube
  tubepost serve                start the API
  tubepost key                  show the API key

Settings: see docs/configuration.md`;

const {version} = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {version: string};

const serve = async () => {
  const config = loadConfig();
  const jobs = new Jobs(config.home);
  const key = apiKey(config.home, config.apiKey);
  const yt = createYouTube({getToken: tokenSource(config.home)});
  const log = {info: (o: object, m: string) => app.log.info(o, m), warn: (o: object, m: string) => app.log.warn(o, m)};
  const worker = createWorker({config, jobs, yt, log});
  const app = await createServer({config, apiKey: key, jobs, yt, worker, version, logger: true});
  const stop = async () => {
    setTimeout(() => process.exit(1), 10e3).unref();
    await worker.stop();
    await app.close();
    jobs.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await app.listen({host: config.host, port: config.port});
  worker.start();
  app.log.info(`API docs: /docs. API key: ${config.apiKey ? 'from TUBEPOST_API_KEY' : `in ${apiKeyFile(config.home)}`}`);
};

const auth = async (args: string[]) => {
  const {home} = loadConfig();
  const i = args.indexOf('--port');
  const port = i < 0 ? 0 : Number(args[i + 1]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port needs a number');
  await signIn(home, {port, host: process.env.TUBEPOST_AUTH_HOST || '127.0.0.1'});
  const {title} = await createYouTube({getToken: tokenSource(home)}).channel();
  console.log(`Signed in. Videos will go to the channel "${title}".`);
};

const [command, ...args] = process.argv.slice(2);
try {
  loadEnvFile();
  if (command === 'serve') await serve();
  else if (command === 'auth') await auth(args);
  else if (command === 'key') { const c = loadConfig(); console.log(apiKey(c.home, c.apiKey)); }
  else if (command === '--version') console.log(version);
  else { console.log(HELP); if (command && !['help', '--help', '-h'].includes(command)) process.exitCode = 1; }
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
