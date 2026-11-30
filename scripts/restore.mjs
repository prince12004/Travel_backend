// Restores a backup made by scripts/backup.mjs into the database in DATABASE_URL.
// Usage: npm run db:restore -- <backup folder> [--force]
// Without --force it refuses a database that already has business records.
import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BSON, MongoClient } from "mongodb";

const [folder, flag] = process.argv.slice(2);
if (!folder) throw new Error("Usage: npm run db:restore -- <backup folder> [--force]");
const source = resolve(folder);
if (!existsSync(join(source, "database"))) throw new Error(`${source} isn't a backup folder (no database/ inside)`);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const dbName = new URL(url.replace(/^mongodb(\+srv)?:/, "http:")).pathname.slice(1);
const SYSTEM = new Set(["permissions", "roles", "role_permissions", "notification_templates", "vendor_types", "users", "user_profiles", "user_roles", "wallets", "refresh_tokens", "audit_logs"]);

const client = await new MongoClient(url).connect();
try {
  const db = client.db(dbName);
  if (flag !== "--force") {
    for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
      if (!SYSTEM.has(name) && (await db.collection(name).estimatedDocumentCount())) throw new Error(`${dbName}.${name} already has data. Restore into an empty database, or add --force to replace everything.`);
    }
  }
  let total = 0;
  for (const file of readdirSync(join(source, "database")).filter((name) => name.endsWith(".json"))) {
    const name = file.slice(0, -5);
    const docs = BSON.EJSON.parse(readFileSync(join(source, "database", file), "utf8"), { relaxed: false });
    await db.collection(name).deleteMany({});
    if (docs.length) await db.collection(name).insertMany(docs);
    total += docs.length;
  }
  if (existsSync(join(source, "uploads"))) cpSync(join(source, "uploads"), "uploads", { recursive: true });
  console.log(`Restored ${total} records into ${dbName}. Run npm run db:push to rebuild indexes.`);
} finally {
  await client.close();
}
