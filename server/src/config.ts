import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CLIENT_ORIGIN: z.string().url().default('http://localhost:5173'),
  SESSION_SECRET: z.string().min(32),
  DATABASE_URL: z.string().min(1),
  MAPS_MODE: z.enum(['fixture', 'live']).default('fixture'),
  LLM_MODE: z.enum(['fixture', 'live']).default('fixture'),
  GOOGLE_MAPS_SERVER_KEY: z.string().default(''),
  MAPS_DAILY_CALL_CAP: z.coerce.number().int().min(1).max(100).default(75),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-6-luna'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(25000),
  MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(10).default(6),
  MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(2000).default(800),
  DEMO_ALICE_PASSWORD: z.string().min(12).optional(),
  DEMO_BOB_PASSWORD: z.string().min(12).optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid server environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;