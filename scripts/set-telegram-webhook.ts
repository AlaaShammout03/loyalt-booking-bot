/**
 * Points the Telegram bot at this server.
 *
 *   npm run telegram:webhook -- https://<id>.ngrok-free.app
 *
 * Registers <url>/webhook/telegram with the secret from .env, so Telegram
 * sends it back in X-Telegram-Bot-Api-Secret-Token on every update.
 */
import { config } from '../src/config';

const API = `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}`;

async function callTelegram(method: string, body?: object): Promise<unknown> {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!json.ok) throw new Error(`${method} failed: ${json.description ?? res.status}`);
  return json.result;
}

async function main() {
  const base = process.argv[2];
  if (!base) {
    console.error('Usage: npm run telegram:webhook -- https://<your-ngrok-host>');
    process.exit(1);
  }

  const url = new URL('/webhook/telegram', base);
  if (url.protocol !== 'https:') {
    console.error(`Telegram only calls https webhooks; got ${url.href}`);
    process.exit(1);
  }

  await callTelegram('setWebhook', {
    url: url.href,
    secret_token: config.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message'],
  });
  console.log(`Webhook set to ${url.href}`);
  console.log(await callTelegram('getWebhookInfo'));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
