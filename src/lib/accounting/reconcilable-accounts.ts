/**
 * A "reconcilable account" is anything with its own GL sub-account that a bank
 * statement can be imported and matched against — BankAccount, PaybillAccount,
 * the corporate Wallet (only once it has a glAccountId linked — most per-user
 * wallets don't), and the PaystackAccount (a singleton row representing the
 * Paystack settlement/clearing float). IDs are globally unique cuids, so
 * resolving one by trying each table is safe and unambiguous, and lets the
 * existing /api/accounting/bank-accounts/[id]/... routes serve any kind
 * without a separate URL space per account type.
 */

import prisma from "@/lib/prisma";

export type ReconcilableAccount = {
    kind: 'BANK' | 'PAYBILL' | 'WALLET' | 'PAYSTACK';
    id: string;
    label: string;
    glAccountId: string;
    currency: string;
};

export async function resolveReconcilableAccount(id: string): Promise<ReconcilableAccount | null> {
    const bank = await prisma.bankAccount.findUnique({
        where: { id },
        select: { id: true, name: true, bankName: true, glAccountId: true, currency: true },
    });
    if (bank) return { kind: 'BANK', id: bank.id, label: `${bank.name} — ${bank.bankName}`, glAccountId: bank.glAccountId, currency: bank.currency || 'KES' };

    const paybill = await prisma.paybillAccount.findUnique({
        where: { id },
        select: { id: true, name: true, paybillNumber: true, glAccountId: true },
    });
    if (paybill) return { kind: 'PAYBILL', id: paybill.id, label: `${paybill.name} — ${paybill.paybillNumber}`, glAccountId: paybill.glAccountId, currency: 'KES' };

    const wallet = await prisma.wallet.findUnique({
        where: { id },
        select: { id: true, glAccountId: true },
    });
    if (wallet?.glAccountId) return { kind: 'WALLET', id: wallet.id, label: 'Fahari Wallet', glAccountId: wallet.glAccountId, currency: 'KES' };

    const paystack = await prisma.paystackAccount.findUnique({
        where: { id },
        select: { id: true, name: true, glAccountId: true, currency: true },
    });
    if (paystack) return { kind: 'PAYSTACK', id: paystack.id, label: paystack.name, glAccountId: paystack.glAccountId, currency: paystack.currency || 'KES' };

    return null;
}

/** Prisma where-clause fragment for "statements belonging to this account", regardless of kind. */
export function statementOwnerFilter(accountId: string) {
    return { OR: [{ bankAccountId: accountId }, { paybillAccountId: accountId }, { walletId: accountId }, { paystackAccountId: accountId }] };
}

/**
 * A JournalLine's debit/credit are always stored as KES (see currency.ts) —
 * so for a reconcilable account whose own currency isn't KES, matching
 * against its bank statement (denominated in that real currency) has to
 * compare against the line's original foreignAmount instead, or every
 * comparison would be reading a KES-converted number as if it were the real
 * foreign-currency figure the bank statement shows.
 */
export function nativeDebitCredit(l: { debit: number; credit: number; foreignAmount?: number | null }) {
    if (l.foreignAmount == null) return { debit: l.debit, credit: l.credit };
    return {
        debit: l.debit > 0 ? l.foreignAmount : 0,
        credit: l.credit > 0 ? l.foreignAmount : 0,
    };
}
