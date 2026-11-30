import { Prisma } from "@prisma/client";

/**
 * On MongoDB, Prisma leaves an unset optional field out of the document, and a
 * filter like `{ revokedAt: null }` then matches nothing (it only matches an
 * explicit null). The code relies on SQL-style null semantics for sign-out,
 * token revocation, unread counts, menus and more, so every write here stores
 * an explicit null for optional fields it didn't set.
 */

type Model = (typeof Prisma.dmmf.datamodel.models)[number];
type Data = Record<string, unknown>;

const models = new Map(Prisma.dmmf.datamodel.models.map((model) => [model.name, model]));

/** Optional, single-value scalar or enum fields without a default (Json excluded: null there needs Prisma.JsonNull). */
export function nullableFields(model: Model) {
  return model.fields.filter((field) => (field.kind === "scalar" || field.kind === "enum") && !field.isRequired && !field.isList && !field.hasDefaultValue && field.type !== "Json");
}

const isObject = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
const asArray = (value: unknown) => (Array.isArray(value) ? value : [value]);

/** Fills unset optional fields with null on one create payload, recursing into nested creates. */
export function fillNulls(modelName: string, data: unknown, exclude: ReadonlySet<string> = new Set()): void {
  const model = models.get(modelName);
  if (!model || !isObject(data)) return;

  // A payload that sets a to-one relation by object (connect/create) is the "checked"
  // input shape, where foreign-key scalars can't appear, so those are left alone.
  const foreignKeys = new Set(model.fields.flatMap((field) => field.relationFromFields ?? []));
  const checked = model.fields.some((field) => field.kind === "object" && (field.relationFromFields?.length ?? 0) > 0 && field.name in data);

  for (const field of nullableFields(model)) {
    if (field.name in data || exclude.has(field.name)) continue;
    if (checked && foreignKeys.has(field.name)) continue;
    data[field.name] = null;
  }
  fillNested(model, data);
}

/** Fills nulls in records created through a payload's relation fields (also used for updates). */
function fillNested(model: Model, data: Data) {
  for (const field of model.fields) {
    if (field.kind !== "object" || !isObject(data[field.name])) continue;
    const nested = data[field.name] as Data;
    // The child's link back to this record is set by Prisma, so it must not be filled.
    const backLink = models.get(field.type)?.fields.find((other) => other.relationName === field.relationName && other !== field);
    const exclude = new Set(backLink?.relationFromFields ?? []);
    const fill = (item: unknown) => fillNulls(field.type, item, exclude);
    if (nested.create) for (const item of asArray(nested.create)) fill(item);
    if (isObject(nested.createMany)) for (const item of asArray(nested.createMany.data)) fill(item);
    if (nested.connectOrCreate) for (const item of asArray(nested.connectOrCreate)) if (isObject(item)) fill(item.create);
    if (nested.upsert) for (const item of asArray(nested.upsert)) if (isObject(item)) fill(item.create);
  }
}

/** Prisma client extension that applies fillNulls to every create. */
export const explicitNulls = Prisma.defineExtension({
  name: "explicit-nulls",
  query: {
    $allModels: {
      create({ model, args, query }) {
        fillNulls(model, args.data);
        return query(args);
      },
      createMany({ model, args, query }) {
        for (const item of asArray(args.data)) fillNulls(model, item);
        return query(args);
      },
      upsert({ model, args, query }) {
        fillNulls(model, args.create);
        const definition = models.get(model);
        if (definition && isObject(args.update)) fillNested(definition, args.update);
        return query(args);
      },
      update({ model, args, query }) {
        const definition = models.get(model);
        if (definition && isObject(args.data)) fillNested(definition, args.data);
        return query(args);
      },
    },
  },
});
