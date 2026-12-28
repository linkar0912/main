import { defineConfig } from "prisma/config";

// Settings for the Prisma commands (generate, migrate). The app itself connects
// through src/lib/database-adapter.ts. Prisma does not read .env by itself, so
// the local one is loaded here; variables that are already set win. CI and the
// production image have no .env.
try {
  process.loadEnvFile(".env");
} catch {
  // No .env.
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: {
    url: process.env.DATABASE_URL ?? "",
    // An empty database that `prisma migrate diff` replays the migrations in (ci.yml).
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
