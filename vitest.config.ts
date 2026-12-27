import { defineConfig } from "vitest/config";
// Each test file gets its own in-memory Postgres and never calls a real model.
export default defineConfig({ test: { env: { PGLITE_DIR: "memory", DATABASE_URL: "", SIM_SPEED: "1", WEATHER: "off", CHAT_PER_MINUTE: "3" }, testTimeout: 20_000 } });
