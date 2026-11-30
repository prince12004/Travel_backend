// Loads apps/server/.env before any other module reads process.env. Real
// environment variables always win; production sets them directly.
try {
  process.loadEnvFile();
} catch {
  // No .env file: fine in production.
}
