import "dotenv/config";
import { z } from "zod";

const EnvironmentSchema = z.object({
  VH_APP_HOST: z.string().trim().min(1).default("127.0.0.1"),
  VH_APP_PORT: z.coerce.number().int().min(1).max(65_535).default(3210),
  MOCK_PUBLIC_URL: z.string().url().default("http://127.0.0.1:3210"),
  VH_DATABASE_PATH: z.string().trim().min(1).default(".video-harness-data/history.sqlite"),
  VH_UI_DIST_DIR: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || undefined),
  CLERK_SECRET_KEY: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || undefined),
});

export type AppConfig = {
  host: string;
  port: number;
  mockPublicUrl: string;
  databasePath?: string;
  uiDistDir?: string;
  clerkSecretKey?: string;
};

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvironmentSchema.parse(environment);
  return {
    host: parsed.VH_APP_HOST,
    port: parsed.VH_APP_PORT,
    mockPublicUrl: parsed.MOCK_PUBLIC_URL,
    databasePath: parsed.VH_DATABASE_PATH,
    ...(parsed.VH_UI_DIST_DIR ? { uiDistDir: parsed.VH_UI_DIST_DIR } : {}),
    ...(parsed.CLERK_SECRET_KEY ? { clerkSecretKey: parsed.CLERK_SECRET_KEY } : {}),
  };
}
