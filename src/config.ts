import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  // Telegram allows 1-256 characters: A-Z, a-z, 0-9, _ and -
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,256}$/, 'use 1-256 characters from A-Z, a-z, 0-9, _ and -'),
  // Any OpenAI-compatible chat API that supports JSON mode (Groq by default).
  LLM_API_KEY: z.string().min(1),
  LLM_BASE_URL: z.string().url(),
  LLM_MODEL: z.string().min(1),
  // Basic-auth sign-in for the staff diary page (/diary).
  DIARY_USER: z.string().min(1),
  DIARY_PASSWORD: z.string().min(8, 'use at least 8 characters'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment (see .env.example):\n${problems}`);
}

export const config = parsed.data;
