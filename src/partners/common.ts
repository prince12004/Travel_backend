import { ForbiddenException, HttpStatus } from "@nestjs/common";
import { z } from "zod";
import { AppError } from "../common/http";
import type { PrismaService } from "../prisma/prisma.service";

export type PartnerKind = "agent" | "vendor";

export const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const upper = (value: unknown) => (typeof value === "string" ? value.trim().toUpperCase() : value);
export const panField = z.preprocess(upper, z.string().regex(PAN, "Enter a valid PAN, e.g. ABCDE1234F"));
export const gstinField = z.preprocess((value) => (value === "" ? undefined : upper(value)), z.string().regex(GSTIN, "Enter a valid 15-character GSTIN").optional());
export const ifscField = z.preprocess(upper, z.string().regex(IFSC, "Enter a valid IFSC, e.g. HDFC0001234"));

/** Documents each partner type uploads for KYC. */
export const KYC_DOCUMENTS: Record<PartnerKind, { type: string; label: string; required: boolean }[]> = {
  agent: [
    { type: "pan_card", label: "PAN card", required: true },
    { type: "address_proof", label: "Business address proof", required: true },
    { type: "gst_certificate", label: "GST certificate", required: false },
    { type: "business_registration", label: "Business registration", required: false },
  ],
  vendor: [
    { type: "pan_card", label: "PAN card", required: true },
    { type: "address_proof", label: "Business address proof", required: true },
    { type: "business_registration", label: "Business registration or licence", required: true },
    { type: "cancelled_cheque", label: "Cancelled cheque (for payouts)", required: true },
    { type: "gst_certificate", label: "GST certificate", required: false },
  ],
};

/** KYC states in which the business details and documents can still be changed. */
export const EDITABLE_KYC = ["DRAFT", "REJECTED", "RESUBMISSION_REQUIRED"];

export async function loadAgent(prisma: PrismaService, userId: string, needApproved = true) {
  const agent = await prisma.agentProfile.findUnique({ where: { userId } });
  if (!agent) throw new ForbiddenException({ message: "This account isn't registered as an agent.", code: "NOT_AGENT" });
  assertActive(agent, needApproved);
  return agent;
}

export async function loadVendor(prisma: PrismaService, userId: string, needApproved = true) {
  const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
  if (!vendor) throw new ForbiddenException({ message: "This account isn't registered as a vendor.", code: "NOT_VENDOR" });
  assertActive(vendor, needApproved);
  return vendor;
}

function assertActive(profile: { kycStatus: string; suspended: boolean }, needApproved: boolean) {
  if (profile.suspended) throw new AppError("Your partner account is suspended. Please contact support.", HttpStatus.FORBIDDEN, "SUSPENDED");
  if (needApproved && profile.kycStatus !== "APPROVED") throw new AppError("This needs an approved account. Complete KYC verification first.", HttpStatus.FORBIDDEN, "KYC_PENDING");
}

export function page(query: Record<string, string | undefined>, max = 50) {
  const current = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(max, Math.max(1, Number(query.pageSize) || 20));
  return { skip: (current - 1) * pageSize, take: pageSize, page: current, pageSize };
}
