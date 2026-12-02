import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

const candidateEnvPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
];

for (const envPath of candidateEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z
    .string()
    .default('postgres://gateway:gateway_pass@localhost:5432/api_gateway'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  API_KEY_PEPPER: z
    .string()
    .min(8)
    .default('dev-super-secret-pepper-change-in-production-32bytes'),
  ADMIN_SECRET: z.string().min(1).default('dev-admin-secret'),
  RATE_LIMIT_FAIL_OPEN: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  LOG_BATCH_SIZE: z.coerce.number().int().positive().default(100),
  LOG_FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  MOCK_UPSTREAM_URL: z.string().url().default('http://localhost:9000'),
});

export const env = envSchema.parse(process.env);
