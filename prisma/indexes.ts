/**
 * Runs after `prisma db push`.
 *
 * 1. Stores an explicit null in optional fields that are missing from existing
 *    documents, so `{ field: null }` filters match them (see src/prisma/explicit-nulls.ts,
 *    which does the same for new writes).
 * 2. Partial unique indexes, below.
 *
 * MongoDB counts a missing or null value as a value, so a plain unique index on
 * an optional field would allow only one document without it. Those fields are
 * therefore not @unique in the schema; they carry a "unique when set" comment,
 * and this script gives each a partial unique index covering only documents
 * where the field is set.
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { nullableFields } from "../src/prisma/explicit-nulls";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const prisma = new PrismaClient();

interface Target { collection: string; field: string }

/** Finds optional fields marked "unique when set" and the collection/field names they're stored under. */
function optionalUniqueFields(schema: string): Target[] {
  const targets: Target[] = [];
  for (const block of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const [, model, body] = block;
    const collection = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    for (const line of body.split("\n")) {
      const field = line.match(/^\s+(\w+)\s+\w+\?\s.*\/\/ unique when set/);
      if (!field) continue;
      targets.push({ collection, field: line.match(/@map\("([^"]+)"\)/)?.[1] ?? field[1] });
    }
  }
  return targets;
}

async function normalizeNulls() {
  type Delegate = { updateMany(args: { where: object; data: object }): Promise<{ count: number }> };
  for (const model of Prisma.dmmf.datamodel.models) {
    const delegate = (prisma as unknown as Record<string, Delegate>)[model.name[0].toLowerCase() + model.name.slice(1)];
    for (const field of nullableFields(model)) {
      const { count } = await delegate.updateMany({ where: { [field.name]: { isSet: false } }, data: { [field.name]: null } });
      if (count) console.log(`set ${count} missing ${model.dbName ?? model.name}.${field.name} to null`);
    }
  }
}

async function main() {
  await normalizeNulls();
  const schema = readFileSync(join(__dirname, "schema.prisma"), "utf8");
  for (const { collection, field } of optionalUniqueFields(schema)) {
    const name = `${collection}_${field}_key`;
    const create = () => prisma.$runCommandRaw({
      createIndexes: collection,
      indexes: [{ key: { [field]: 1 }, name, unique: true, partialFilterExpression: { [field]: { $type: "string" } } }],
    });
    try {
      // Succeeds as a no-op when the partial index already exists.
      await create();
      continue;
    } catch (error) {
      // A plain unique index with this name exists (from before these fields were
      // taken out of the schema's @unique): replace it.
      if (!/IndexKeySpecsConflict|IndexOptionsConflict|already exists with different options|85|86/.test(String(error))) throw error;
    }
    await prisma.$runCommandRaw({ dropIndexes: collection, index: name });
    await create();
    console.log(`partial unique index: ${collection}.${field}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
