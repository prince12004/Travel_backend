import { HttpStatus } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { ConcurrentChange } from "../bookings/inventory";
import { AppError } from "../common/http";

type Tx = Prisma.TransactionClient;

export type WalletReason = "TOP_UP" | "BOOKING" | "REFUND" | "COMMISSION" | "WITHDRAWAL" | "ADJUSTMENT";

/**
 * Moves money in or out of a wallet and writes the matching ledger row.
 * Call inside a transaction wrapped in withRetry: the balance is changed with
 * compare-and-set, so a concurrent change raises ConcurrentChange and the whole
 * transaction runs again. The idempotency key makes a repeat a no-op (returns
 * the original entry), and a debit can never take the balance below zero.
 */
export async function moveMoney(tx: Tx, input: { userId: string; kind: "CREDIT" | "DEBIT"; amount: number; reason: WalletReason; reference: string; idempotencyKey: string }) {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new AppError("Amount must be a positive whole number of rupees.", HttpStatus.BAD_REQUEST, "BAD_AMOUNT");
  const existing = await tx.walletTransaction.findFirst({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return existing;
  const wallet = (await tx.wallet.findUnique({ where: { userId: input.userId } })) ?? (await tx.wallet.create({ data: { userId: input.userId } }));
  const balance = wallet.balance + (input.kind === "CREDIT" ? input.amount : -input.amount);
  if (balance < 0) throw new AppError(`Not enough wallet balance. Available: ₹${wallet.balance.toLocaleString("en-IN")}.`, HttpStatus.CONFLICT, "INSUFFICIENT_FUNDS");
  const updated = await tx.wallet.updateMany({ where: { id: wallet.id, balance: wallet.balance }, data: { balance } });
  if (updated.count !== 1) throw new ConcurrentChange();
  return tx.walletTransaction.create({ data: { walletId: wallet.id, kind: input.kind, reason: input.reason, amount: input.amount, balanceAfter: balance, reference: input.reference, idempotencyKey: input.idempotencyKey } });
}
