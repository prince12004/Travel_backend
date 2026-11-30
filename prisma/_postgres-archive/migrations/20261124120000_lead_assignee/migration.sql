-- Current owner of each enquiry, so "assigned to me" means the present owner, not anyone ever assigned.
ALTER TABLE "leads" ADD COLUMN "assignee_id" TEXT;
CREATE INDEX "leads_assignee_id_idx" ON "leads"("assignee_id");

UPDATE "leads" AS l SET "assignee_id" = a."staff_id"
FROM (
  SELECT DISTINCT ON ("lead_id") "lead_id", "staff_id" FROM "lead_assignments" ORDER BY "lead_id", "assigned_at" DESC
) AS a
WHERE a."lead_id" = l."id";
