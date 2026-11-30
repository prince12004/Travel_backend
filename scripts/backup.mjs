// Backs up the app database (every collection, as Extended JSON so ids and dates
// stay exact) and the uploads folder into BACKUP_DIR/<timestamp>/, then keeps the
// newest BACKUP_KEEP backups. Run: npm run db:backup (cron it nightly in production).
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BSON, MongoClient } from "mongodb";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const dbName = new URL(url.replace(/^mongodb(\+srv)?:/, "http:")).pathname.slice(1);
if (!dbName) throw new Error("DATABASE_URL must name the database, e.g. .../meridian_travels?...");
const root = resolve(process.env.BACKUP_DIR ?? "backups");
const keep = Math.max(1, Number(process.env.BACKUP_KEEP ?? 14));
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const target = join(root, stamp);

const client = await new MongoClient(url).connect();
try {
  const db = client.db(dbName);
  mkdirSync(join(target, "database"), { recursive: true });
  let total = 0;
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    const docs = await db.collection(name).find().toArray();
    writeFileSync(join(target, "database", `${name}.json`), BSON.EJSON.stringify(docs, { relaxed: false }));
    total += docs.length;
  }
  if (existsSync("uploads")) cpSync("uploads", join(target, "uploads"), { recursive: true });
  writeFileSync(join(target, "manifest.json"), JSON.stringify({ database: dbName, records: total, createdAt: new Date().toISOString() }, null, 2));
  console.log(`Backed up ${total} records from ${dbName} to ${target}`);
} finally {
  await client.close();
}
const old = readdirSync(root).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort().slice(0, -keep);
for (const name of old) rmSync(join(root, name), { recursive: true, force: true });
if (old.length) console.log(`Removed ${old.length} older backup(s)`);
