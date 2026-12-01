import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

/** Drizzle Kit 配置：schema 来自 shared 包，迁移产物放本地 migrations */
export default defineConfig({
  schema: '../../packages/shared/src/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://user:pass@localhost:5432/desk_english',
  },
  verbose: true,
  strict: true,
});
