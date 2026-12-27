import { existsSync } from "node:fs";
// Import this first: loads .env locally. Real environment variables win.
if (existsSync(".env")) process.loadEnvFile(".env");
