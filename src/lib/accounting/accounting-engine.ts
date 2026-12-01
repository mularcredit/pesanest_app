
import prisma from "@/lib/prisma";
import { resolveTransferLeg } from "./cash-movement-gl";
import { convertLinesToKes } from "./currency";

// ─── Helpers ────────────────────────────────────────────────────────────────

async function getNextEntryNumber(): Promise<string> {
    const seq = await (prisma as any).documentSequence.upsert({
        where: { prefix: 'JE' },
        update: { lastNumber: { increment: 1 } },
        create: { prefix: 'JE', lastNumber: 1 },
    });
    return `JE-${String(seq.lastNumber).padStart(6, '0')}`;
}

async function writeAuditLog(params: {
    actorId?: string;
    actorEmail?: string;
    action: string;
    entity: string;
    entityId?: string;
    before?: object;
    after?: object;
}) {
    try {
        await (prisma as any).auditLog.create({ data: params });
    } catch {
        // Audit failure must never abort a financial operation — log to stderr only
        console.error('[AuditLog] Failed to write audit entry:', params);
    }
}

/**
 * Throws if `date` falls in a closed accounting period.
 * Also throws if the fiscal year itself is closed.
 */
async function assertPostingAllowed(date: Date): Promise<void> {
    const period = await (prisma as any).accountingPeriod.findFirst({
        where: {
            startDate: { lte: date },
            endDate: { gte: date },
        },
    });

    if (period?.isClosed) {
        throw new Error(
            `Posting not allowed: accounting period "${period.name}" is closed.`
        );
    }

    if (period) {
        const fy = await (prisma as any).fiscalYear.findUnique({
            where: { id: period.fiscalYearId },
        });
        if (fy?.isClosed) {
            throw new Error(
                `Posting not allowed: fiscal year "${fy.name}" is closed.`
            );
        }
    }
}

// ─── Engine ─────────────────────────────────────────────────────────────────

export class AccountingEngine {

    /**
     * Posts a Journal Entry (General Ledger).
     * Enforces: double-entry balance, open period, gapless numbering, audit log.
     */
    static async postJournalEntry(
        data: {
            date: Date;
            description: string;
            reference?: string;
            receiptUrl?: string | null;
            lines: { accountId: string; debit: number; credit: number; description?: string; costCentreId?: string; currency?: string }[];
            source?: {
                expenseId?: string;
                invoiceId?: string;
                paymentId?: string;
                saleId?: string;
                creditNoteId?: string;
                requisitionId?: string;
                monthlyBudgetId?: string;
                assetId?: string;
            };
            userId?: string;
            reversalOfId?: string;
        }
    ) {
        // 1. Period guard
        await assertPostingAllowed(data.date);

        // 2. Convert any foreign-currency line (e.g. a USD bank/equity account)
        // to its KES equivalent — see currency.ts. Lines with no currency, or
        // currency "KES", pass through unchanged.
        const convertedLines = await convertLinesToKes(prisma as any, data.lines, data.date);

        // 3. Double-entry validation (on the KES-equivalent amounts — the
        // only numbers every line shares a common unit for)
        const totalDebit = convertedLines.reduce((sum, line) => sum + line.debit, 0);
        const totalCredit = convertedLines.reduce((sum, line) => sum + line.credit, 0);

        if (Math.abs(totalDebit - totalCredit) > 0.01) {
            throw new Error(`Double Entry Mismatch: Debits (${totalDebit}) != Credits (${totalCredit})`);
        }

        // 4. Gapless sequence number
        const entryNumber = await getNextEntryNumber();

        // 5. Create the entry
        const entry = await (prisma as any).journalEntry.create({
            data: {
                entryNumber,
                date: data.date,
                description: data.description,
                reference: data.reference,
                receiptUrl: data.receiptUrl,
                expenseId: data.source?.expenseId,
                invoiceId: data.source?.invoiceId,
                saleId: data.source?.saleId,
                paymentId: data.source?.paymentId,
                creditNoteId: data.source?.creditNoteId,
                requisitionId: data.source?.requisitionId,
                monthlyBudgetId: data.source?.monthlyBudgetId,
                assetId: data.source?.assetId,
                reversalOfId: data.reversalOfId,
                createdBy: data.userId,
                status: 'POSTED',
                lines: {
                    create: convertedLines.map(line => ({
                        accountId: line.accountId,
                        debit: line.debit,
                        credit: line.credit,
                        description: line.description || data.description,
                        currency: line.currency,
                        foreignAmount: line.foreignAmount,
                        exchangeRate: line.exchangeRate,
                        ...(line.costCentreId && { costCentreId: line.costCentreId })
                    }))
                }
            }
        });

        // 5. Audit log
        await writeAuditLog({
            actorId: data.userId,
            action: data.reversalOfId ? 'JOURNAL_REVERSE' : 'JOURNAL_POST',
            entity: 'JournalEntry',
            entityId: entry.id,
            after: { entryNumber, description: data.description, reference: data.reference },
        });

        return entry;
    }

    /**
     * Creates a contra-entry that reverses an existing posted journal entry.
     * The original entry is left untouched (append-only ledger).
     *
     * `reversalDate` defaults to today, but can be set to match the original
     * entry's own date (or any date in between) — correcting a prior period's
     * mistake with a reversal dated "today" splits the correction across two
     * periods: the original period stays overstated (its entry is never
     * offset there) and whichever period the reversal lands in absorbs a
     * credit/debit that has nothing to do with its own activity.
     */
    static async createReversal(
        entryId: string,
        userId: string,
        reason: string,
        reversalDate: Date = new Date()
    ) {
        const original = await (prisma as any).journalEntry.findUnique({
            where: { id: entryId },
            include: { lines: true },
        });

        if (!original) throw new Error(`Journal entry ${entryId} not found`);

        // Check it hasn't already been reversed
        const alreadyReversed = await (prisma as any).journalEntry.findFirst({
            where: { reversalOfId: entryId },
        });
        if (alreadyReversed) {
            throw new Error(`Entry ${entryId} has already been reversed (${alreadyReversed.entryNumber})`);
        }

        // Period guard on the reversal's own date (open period required)
        await assertPostingAllowed(reversalDate);

        const reversalLines = original.lines.map((line: any) => ({
            accountId: line.accountId,
            debit: line.credit,   // swap debit ↔ credit
            credit: line.debit,
            description: `Reversal: ${line.description || original.description}`,
        }));

        return this.postJournalEntry({
            date: reversalDate,
            description: `Reversal of ${original.entryNumber}: ${reason}`,
            reference: original.reference ? `REV-${original.reference}` : undefined,
            lines: reversalLines,
            reversalOfId: original.id,
            userId,
        });
    }

    /**
     * Voids a posted journal entry: posts the reversing contra-entry (via
     * createReversal) and additionally flags the original VOID, so the ledger
     * clearly shows it was cancelled rather than leaving it looking like an
     * active, uncorrected POSTED entry.
     */
    static async voidJournalEntry(entryId: string, userId: string, reason: string, reversalDate?: Date) {
        const original = await (prisma as any).journalEntry.findUnique({ where: { id: entryId } });
        if (!original) throw new Error(`Journal entry ${entryId} not found`);
        if (original.status === 'VOID') throw new Error('This entry has already been voided');

        const reversal = await this.createReversal(entryId, userId, reason, reversalDate);

        await (prisma as any).journalEntry.update({
            where: { id: entryId },
            data: { status: 'VOID' },
        });

        await writeAuditLog({
            actorId: userId,
            action: 'JOURNAL_VOID',
            entity: 'JournalEntry',
            entityId: entryId,
            after: { reason, reversalEntryId: reversal.id },
        });

        return reversal;
    }

    /**
     * Finalizes a DRAFT entry into the ledger in place — assigns its gapless
     * entryNumber and flips it to POSTED, rather than creating a duplicate row.
     */
    static async postDraftEntry(entryId: string, userId: string) {
        const draft = await (prisma as any).journalEntry.findUnique({ where: { id: entryId }, include: { lines: true } });
        if (!draft) throw new Error(`Journal entry ${entryId} not found`);
        if (draft.status !== 'DRAFT') throw new Error('Only draft entries can be posted');

        await assertPostingAllowed(draft.date);

        const totalDebit = draft.lines.reduce((s: number, l: any) => s + l.debit, 0);
        const totalCredit = draft.lines.reduce((s: number, l: any) => s + l.credit, 0);
        if (Math.abs(totalDebit - totalCredit) > 0.01) {
            throw new Error(`Double Entry Mismatch: Debits (${totalDebit}) != Credits (${totalCredit})`);
        }

        const entryNumber = await getNextEntryNumber();
        const posted = await (prisma as any).journalEntry.update({
            where: { id: entryId },
            data: { status: 'POSTED', entryNumber },
            include: { lines: true },
        });

        await writeAuditLog({
            actorId: userId,
            action: 'JOURNAL_POST_DRAFT',
            entity: 'JournalEntry',
            entityId: entryId,
            after: { entryNumber },
        });

        return posted;
    }

    /**
     * Updates a DRAFT journal entry in place. Only drafts are mutable —
     * POSTED/VOID entries are append-only and must be corrected via a reversal.
     */
    static async updateDraftEntry(
        entryId: string,
        data: {
            date: Date;
            description: string;
            reference?: string;
            receiptUrl?: string | null;
            lines: { accountId: string; debit: number; credit: number; description?: string }[];
        }
    ) {
        const existing = await (prisma as any).journalEntry.findUnique({ where: { id: entryId } });
        if (!existing) throw new Error(`Journal entry ${entryId} not found`);
        if (existing.status !== 'DRAFT') {
            throw new Error('Only draft entries can be edited — posted entries are append-only');
        }

        const totalDebit = data.lines.reduce((s, l) => s + l.debit, 0);
        const totalCredit = data.lines.reduce((s, l) => s + l.credit, 0);
        if (Math.abs(totalDebit - totalCredit) > 0.01) {
            throw new Error(`Journal does not balance: debits ${totalDebit} != credits ${totalCredit}`);
        }

        return (prisma as any).$transaction(async (tx: any) => {
            await tx.journalLine.deleteMany({ where: { entryId } });
            return tx.journalEntry.update({
                where: { id: entryId },
                data: {
                    date: data.date,
                    description: data.description,
                    reference: data.reference,
                    receiptUrl: data.receiptUrl,
                    lines: {
                        create: data.lines.map(line => ({
                            accountId: line.accountId,
                            debit: line.debit,
                            credit: line.credit,
                            description: line.description || data.description,
                        })),
                    },
                },
                include: { lines: true },
            });
        });
    }

    /**
     * Edits a POSTED entry in place — admin-only, and intentionally breaks the
     * append-only rule (correcting via void+reversal is the safer default; this
     * exists for admins who explicitly want a direct fix instead of two more
     * entries in the ledger). Records a before/after audit log since there's no
     * reversal trail covering the change. VOID entries stay untouchable.
     */
    static async editPostedEntry(
        entryId: string,
        userId: string,
        data: {
            date: Date;
            description: string;
            reference?: string;
            receiptUrl?: string | null;
            lines: { accountId: string; debit: number; credit: number; description?: string }[];
        }
    ) {
        const existing = await (prisma as any).journalEntry.findUnique({ where: { id: entryId }, include: { lines: true } });
        if (!existing) throw new Error(`Journal entry ${entryId} not found`);
        if (existing.status === 'VOID') throw new Error('Voided entries cannot be edited');

        const totalDebit = data.lines.reduce((s, l) => s + l.debit, 0);
        const totalCredit = data.lines.reduce((s, l) => s + l.credit, 0);
        if (Math.abs(totalDebit - totalCredit) > 0.01) {
            throw new Error(`Journal does not balance: debits ${totalDebit} != credits ${totalCredit}`);
        }

        // The entry's original date and the new date both need an open period —
        // otherwise this either edits into, or moves money out of, closed books.
        await assertPostingAllowed(existing.date);
        await assertPostingAllowed(data.date);

        const before = {
            date: existing.date,
            description: existing.description,
            reference: existing.reference,
            lines: existing.lines.map((l: any) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, description: l.description })),
        };

        const updated = await (prisma as any).$transaction(async (tx: any) => {
            await tx.journalLine.deleteMany({ where: { entryId } });
            return tx.journalEntry.update({
                where: { id: entryId },
                data: {
                    date: data.date,
                    description: data.description,
                    reference: data.reference,
                    receiptUrl: data.receiptUrl,
                    lines: {
                        create: data.lines.map((line) => ({
                            accountId: line.accountId,
                            debit: line.debit,
                            credit: line.credit,
                            description: line.description || data.description,
                        })),
                    },
                },
                include: { lines: true },
            });
        });

        await writeAuditLog({
            actorId: userId,
            action: 'JOURNAL_EDIT_POSTED',
            entity: 'JournalEntry',
            entityId: entryId,
            before,
            after: { date: data.date, description: data.description, reference: data.reference, lines: data.lines },
        });

        return updated;
    }

    /**
     * AUTOMATION: Post an Expense to the Ledger
     *
     * `externalReference` is the real Paystack transfer reference when this
     * payment actually went out through Paystack — without it, there's no
     * shared key between a journal entry and the real Paystack transaction it
     * represents, so reconciling the books against Paystack's own balance
     * later can only ever guess by amount/date, which is ambiguous whenever
     * amounts repeat (round KES figures very often do).
     */
    static async postExpensePayment(expenseId: string, paidFromAccountId: string, externalReference?: string) {
        const expense = await (prisma as any).expense.findUnique({
            where: { id: expenseId }
        });

        if (!expense) throw new Error("Expense not found");

        // Idempotency: skip if already posted
        const existing = await (prisma as any).journalEntry.findFirst({
            where: { expenseId: expense.id, reversalOfId: null }
        });
        if (existing) return existing;

        // isActive: true — an archived account can share its name with a still-
        // selectable expense category (e.g. "Accommodation", archived 2026-07-28
        // but still postable here since this lookup never checked status), which
        // silently kept routing new payments into a GL account nobody could see
        // or select in the Chart of Accounts. Treat an archived match the same
        // as no match at all, and fall back to the default account instead.
        let expenseAccount = await prisma.account.findFirst({
            where: { name: expense.category, type: 'EXPENSE', isActive: true }
        });

        if (!expenseAccount) {
            expenseAccount = await prisma.account.findFirst({ where: { code: '6000' } });
        }

        if (!expenseAccount) throw new Error("No GL Account found for this expense category");

        const currency = expense.currency || 'KES';

        await this.postJournalEntry({
            date: new Date(),
            description: `Payment for Expense: ${expense.title}`,
            reference: externalReference ? `EXP-${expenseId.substring(0, 8)}-${externalReference}` : `EXP-${expenseId.substring(0, 8)}`,
            source: { expenseId: expense.id },
            lines: [
                { accountId: expenseAccount.id, debit: expense.amount, credit: 0, currency },
                { accountId: paidFromAccountId, debit: 0, credit: expense.amount, currency }
            ]
        });
    }

    /**
     * AUTOMATION: Post a Requisition Payment to the Ledger
     *
     * See postExpensePayment's doc comment — `externalReference` is the real
     * Paystack transfer reference, when this requisition was actually paid
     * out through Paystack.
     */
    static async postRequisitionPayment(requisitionId: string, paidFromAccountId: string, externalReference?: string) {
        const requisition = await prisma.requisition.findUnique({
            where: { id: requisitionId }
        });

        if (!requisition) throw new Error("Requisition not found");

        // Idempotency: skip if already posted
        const existingReqEntry = await (prisma as any).journalEntry.findFirst({
            where: { requisitionId: requisition.id, reversalOfId: null }
        });
        if (existingReqEntry) return existingReqEntry;

        let expenseAccount: any = null;

        if ((requisition as any).accountId) {
            expenseAccount = await prisma.account.findUnique({ where: { id: (requisition as any).accountId } });
        }

        if (!expenseAccount) {
            // isActive: true — see postExpensePayment above for why an archived
            // account must not be matched here.
            expenseAccount = await prisma.account.findFirst({
                where: { name: requisition.category, type: 'EXPENSE', isActive: true }
            });

            if (!expenseAccount) {
                expenseAccount = await prisma.account.findFirst({ where: { code: '6000' } });
            }
        }

        if (!expenseAccount) throw new Error("No GL Account found for this requisition");

        await this.postJournalEntry({
            date: new Date(),
            description: `Payment for Requisition: ${requisition.title}`,
            reference: externalReference ? `REQ-${requisitionId.substring(0, 8)}-${externalReference}` : `REQ-${requisitionId.substring(0, 8)}`,
            source: { requisitionId: requisition.id },
            lines: [
                { accountId: expenseAccount.id, debit: requisition.amount, credit: 0 },
                { accountId: paidFromAccountId, debit: 0, credit: requisition.amount }
            ]
        });
    }

    /**
     * AUTOMATION: Post a Monthly Budget Disbursement to the Ledger
     */
    static async postBudgetDisbursement(budgetId: string, paidFromAccountId: string) {
        const budget = await (prisma as any).monthlyBudget.findUnique({
            where: { id: budgetId }
        });

        if (!budget) throw new Error("Budget not found");

        // Idempotency: skip if already posted
        const existingBudgetEntry = await (prisma as any).journalEntry.findFirst({
            where: { monthlyBudgetId: budget.id, reversalOfId: null }
        });
        if (existingBudgetEntry) return existingBudgetEntry;

        const expenseAccount = await prisma.account.findFirst({ where: { code: '6000' } });
        if (!expenseAccount) throw new Error("Operating Expenses (6000) Account not found");

        await this.postJournalEntry({
            date: new Date(),
            description: `Disbursement: ${budget.month}/${budget.year} Budget - ${budget.branch}`,
            reference: `BUD-${budgetId.substring(0, 8)}`,
            source: { monthlyBudgetId: budget.id },
            lines: [
                { accountId: expenseAccount.id, debit: budget.totalAmount, credit: 0 },
                { accountId: paidFromAccountId, debit: 0, credit: budget.totalAmount }
            ]
        });
    }

    /**
     * AUTOMATION: Post a Sale (Invoice) to the Ledger.
     * VAT-aware: if the sale has a tax amount, splits posting into
     *   Dr AR (gross) / Cr Revenue (net) / Cr Output VAT 2200
     * If an entry already exists it is skipped — use createReversal() if the sale changes.
     */
    static async postSaleInvoice(saleId: string, userId?: string) {
        const sale = await prisma.sale.findUnique({
            where: { id: saleId },
            include: { customer: true }
        });

        if (!sale) throw new Error("Sale not found");

        // Idempotency: skip if already posted
        const existing = await (prisma as any).journalEntry.findFirst({
            where: { saleId: sale.id, reversalOfId: null }
        });
        if (existing) return existing;

        const arAccount = await prisma.account.findFirst({ where: { code: '1200' } });
        const revenueAccount = await prisma.account.findFirst({ where: { code: '4000' } });
        if (!arAccount || !revenueAccount) throw new Error("Missing AR (1200) or Revenue (4000) Accounts in GL");

        const gross = Number(sale.totalAmount);
        const tax = Number(sale.taxAmount);
        const net = gross - tax;
        const currency = sale.currency || 'KES';

        if (tax > 0) {
            // Ensure Output VAT liability account exists
            let outputVatAccount = await prisma.account.findFirst({ where: { code: '2200' } });
            if (!outputVatAccount) {
                outputVatAccount = await prisma.account.create({
                    data: { code: '2200', name: 'Output VAT Payable', type: 'LIABILITY', subtype: 'TAX' }
                });
            }

            return this.postJournalEntry({
                date: sale.issueDate,
                description: `Invoice #${sale.invoiceNumber} for ${sale.customer.name}`,
                reference: sale.invoiceNumber,
                source: { saleId: sale.id },
                userId,
                lines: [
                    { accountId: arAccount.id, debit: gross, credit: 0, description: 'AR — gross invoice', currency },
                    { accountId: revenueAccount.id, debit: 0, credit: net, description: 'Revenue — net of VAT', currency },
                    { accountId: outputVatAccount.id, debit: 0, credit: tax, description: 'Output VAT', currency },
                ]
            });
        }

        return this.postJournalEntry({
            date: sale.issueDate,
            description: `Invoice #${sale.invoiceNumber} for ${sale.customer.name}`,
            reference: sale.invoiceNumber,
            source: { saleId: sale.id },
            userId,
            lines: [
                { accountId: arAccount.id, debit: gross, credit: 0, currency },
                { accountId: revenueAccount.id, debit: 0, credit: gross, currency }
            ]
        });
    }

    /**
     * AUTOMATION: Post a Credit Note to the Ledger
     */
    static async postCreditNote(creditNoteId: string) {
        const creditNote = await prisma.creditNote.findUnique({
            where: { id: creditNoteId },
            include: { customer: true }
        });

        if (!creditNote) throw new Error("Credit Note not found");

        // Idempotency: skip if already posted
        const existingCnEntry = await (prisma as any).journalEntry.findFirst({
            where: { creditNoteId: creditNote.id, reversalOfId: null }
        });
        if (existingCnEntry) return existingCnEntry;

        const arAccount = await prisma.account.findFirst({ where: { code: '1200' } });

        let returnsAccount = await prisma.account.findFirst({ where: { code: '4100' } });
        if (!returnsAccount) {
            returnsAccount = await prisma.account.findFirst({
                where: { name: { contains: 'Return', mode: 'insensitive' } }
            });
        }

        if (!arAccount) throw new Error("Missing AR (1200) Account");
        if (!returnsAccount) throw new Error("Missing Sales Return Account");

        return this.postJournalEntry({
            date: creditNote.createdAt,
            description: `Credit Note #${creditNote.cnNumber} for ${creditNote.customer.name} - ${creditNote.reason}`,
            reference: creditNote.cnNumber,
            source: { creditNoteId: creditNote.id },
            lines: [
                { accountId: returnsAccount.id, debit: creditNote.amount, credit: 0 },
                { accountId: arAccount.id, debit: 0, credit: creditNote.amount }
            ]
        });
    }

    /**
     * AUTOMATION: Post Asset Purchase to Ledger
     */
    static async postAssetPurchase(assetId: string) {
        const asset = await (prisma as any).asset.findUnique({ where: { id: assetId } });
        if (!asset) throw new Error("Asset not found");

        // Idempotency via the real assetId relation, not text-matching a reference
        // string — a reference-format change is exactly what let the 2026-08-06
        // ledger re-sync double-post ~30 assets that were already journaled under
        // an older format the string check no longer recognized. status != VOID
        // (not reversalOfId: null) because voiding an entry only flips its status;
        // it never clears reversalOfId on the original row.
        const existingEntry = await prisma.journalEntry.findFirst({
            where: { assetId: asset.id, status: { not: 'VOID' } },
        });
        if (existingEntry) return existingEntry;

        // isActive: true — see postExpensePayment's note on why an archived
        // account must not be matched by category name alone.
        let assetAccount = await prisma.account.findFirst({
            where: { name: asset.category, type: 'ASSET', isActive: true }
        });
        if (!assetAccount) {
            assetAccount = await prisma.account.upsert({
                where: { code: '1500' },
                update: {},
                create: {
                    code: '1500',
                    name: 'Fixed Assets',
                    type: 'ASSET',
                    subtype: 'FIXED_ASSET',
                    description: 'Default account for asset purchases'
                }
            });
        }

        // Cash side resolves to whichever real bank/paybill/Paystack account
        // this actually settled through, so it lands on that account's own
        // glAccountId and is visible to Bank Reconciliation — falling back
        // to a generic Cash on Hand bucket only when no account was picked.
        const bankAccount = await resolveTransferLeg(prisma as any, {
            bankAccountId: asset.bankAccountId || null,
            paybillAccountId: asset.paybillAccountId || null,
            paystackAccountId: asset.paystackAccountId || null,
            kind: asset.paystackAccountId ? 'PAYSTACK' : asset.paybillAccountId ? 'PAYBILL' : 'BANK',
        });

        try {
            const currency = asset.currency || 'KES';
            return await this.postJournalEntry({
                date: asset.purchaseDate,
                description: `Asset Purchase: ${asset.name}`,
                reference: `ASSET-${asset.id}`, // human-readable audit trail only — no longer load-bearing for dedup
                source: { assetId: asset.id },
                lines: [
                    { accountId: assetAccount.id, debit: asset.purchasePrice, credit: 0, currency },
                    { accountId: bankAccount.id, debit: 0, credit: asset.purchasePrice, currency }
                ]
            });
        } catch (e: any) {
            // Lost a race against a concurrent post for the same asset (e.g. a
            // double-click, or this running alongside syncAssetsToLedger) — the
            // database's own uniqueness rule rejected our insert. Behave like the
            // normal idempotency path: return whoever's insert won instead of
            // surfacing a raw database error.
            if (e?.code === 'P2002') {
                const winner = await prisma.journalEntry.findFirst({
                    where: { assetId: asset.id, status: { not: 'VOID' } },
                });
                if (winner) return winner;
            }
            throw e;
        }
    }

    /**
     * AUTOMATION: Post Depreciation Entry.
     * Idempotent — skips silently if the period reference was already posted.
     */
    static async postAssetDepreciation(assetId: string, amount: number, period: string) {
        const asset = await (prisma as any).asset.findUnique({ where: { id: assetId } });
        if (!asset) throw new Error("Asset not found");

        const depRef = `DEP-${period}-${asset.id.substring(0, 6)}`;

        // Idempotency: skip if this period was already posted for this asset
        const already = await (prisma as any).journalEntry.findFirst({
            where: { reference: depRef },
        });
        if (already) return already;

        let expenseAccount = await prisma.account.findFirst({ where: { code: '6050' } });
        let accumAccount = await prisma.account.findFirst({ where: { code: '1600' } });

        if (!expenseAccount) {
            expenseAccount = await prisma.account.create({
                data: { code: '6050', name: 'Depreciation Expense', type: 'EXPENSE' }
            });
        }
        if (!accumAccount) {
            accumAccount = await prisma.account.create({
                data: { code: '1600', name: 'Accumulated Depreciation', type: 'ASSET', subtype: 'CONTRA' }
            });
        }

        return this.postJournalEntry({
            date: new Date(),
            description: `Depreciation (${period}): ${asset.name}`,
            reference: depRef,
            lines: [
                { accountId: expenseAccount.id, debit: amount, credit: 0 },
                { accountId: accumAccount.id, debit: 0, credit: amount }
            ]
        });
    }

    /**
     * AUTOMATION: Post Vendor Invoice to Ledger.
     * Input VAT-aware: if the invoice has a tax amount, splits posting into
     *   Dr Expense (net) / Dr Input VAT 2100 / Cr AP (gross)
     */
    static async postVendorInvoice(invoiceId: string) {
        const invoice = await prisma.invoice.findUnique({
            where: { id: invoiceId },
            include: { vendor: true, items: true }
        });

        if (!invoice) throw new Error("Invoice not found");

        const apAccount = await prisma.account.findFirst({ where: { code: '2000' } });
        if (!apAccount) throw new Error("Missing Accounts Payable (2000) Account");

        const expenseAccount = await prisma.account.findFirst({ where: { code: '6000' } });
        if (!expenseAccount) throw new Error("Missing Operating Expenses (6000) Account");

        const gross = Number(invoice.amount);
        const tax = Number(invoice.taxAmount);
        const net = gross - tax;
        const currency = invoice.currency || 'KES';

        if (tax > 0) {
            let inputVatAccount = await prisma.account.findFirst({ where: { code: '2100' } });
            if (!inputVatAccount) {
                inputVatAccount = await prisma.account.create({
                    data: { code: '2100', name: 'Input VAT Recoverable', type: 'ASSET', subtype: 'TAX' }
                });
            }

            return this.postJournalEntry({
                date: invoice.invoiceDate,
                description: `Vendor Invoice #${invoice.invoiceNumber} - ${invoice.vendor.name}`,
                reference: invoice.invoiceNumber,
                source: { invoiceId: invoice.id },
                lines: [
                    { accountId: expenseAccount.id, debit: net, credit: 0, description: 'Expense — net of VAT', currency },
                    { accountId: inputVatAccount.id, debit: tax, credit: 0, description: 'Input VAT', currency },
                    { accountId: apAccount.id, debit: 0, credit: gross, description: 'AP — gross payable', currency },
                ]
            });
        }

        return this.postJournalEntry({
            date: invoice.invoiceDate,
            description: `Vendor Invoice #${invoice.invoiceNumber} - ${invoice.vendor.name}`,
            reference: invoice.invoiceNumber,
            source: { invoiceId: invoice.id },
            lines: [
                { accountId: expenseAccount.id, debit: gross, credit: 0, description: invoice.description || undefined, currency },
                { accountId: apAccount.id, debit: 0, credit: gross, currency }
            ]
        });
    }

    /**
     * AUTOMATION: Post Vendor Payment to Ledger.
     * WHT-aware: if the invoice has a whtAmount, splits posting into
     *   Dr AP (gross) / Cr Cash (net of WHT) / Cr WHT Payable 2300
     */
    static async postVendorPayment(
        invoiceId: string,
        paymentAmount: number,
        settlement?: { bankAccountId?: string | null; paybillAccountId?: string | null; paystackAccountId?: string | null }
    ) {
        const invoice = await prisma.invoice.findUnique({
            where: { id: invoiceId },
            include: { vendor: true }
        });

        if (!invoice) throw new Error("Invoice not found");

        const apAccount = await prisma.account.findFirst({ where: { code: '2000' } });
        // Cash side resolves to whichever real bank/paybill/Paystack account
        // this actually settled through, so it lands on that account's own
        // glAccountId and is visible to Bank Reconciliation — falling back
        // to a generic Cash on Hand bucket only when no account was picked.
        const cashAccount = await resolveTransferLeg(prisma as any, {
            bankAccountId: settlement?.bankAccountId || null,
            paybillAccountId: settlement?.paybillAccountId || null,
            paystackAccountId: settlement?.paystackAccountId || null,
            kind: settlement?.paystackAccountId ? 'PAYSTACK' : settlement?.paybillAccountId ? 'PAYBILL' : 'BANK',
        });

        if (!apAccount || !cashAccount) throw new Error("Missing AP (2000) or Cash (1000) Account");

        const wht = Number(invoice.whtAmount);
        const currency = invoice.currency || 'KES';

        if (wht > 0) {
            let whtPayableAccount = await prisma.account.findFirst({ where: { code: '2300' } });
            if (!whtPayableAccount) {
                whtPayableAccount = await prisma.account.create({
                    data: { code: '2300', name: 'Withholding Tax Payable', type: 'LIABILITY', subtype: 'TAX' }
                });
            }

            const netCash = paymentAmount - wht;

            return this.postJournalEntry({
                date: new Date(),
                description: `Payment for Invoice #${invoice.invoiceNumber} - ${invoice.vendor.name}`,
                reference: `PAY-${invoice.invoiceNumber}`,
                source: { invoiceId: invoice.id },
                lines: [
                    { accountId: apAccount.id, debit: paymentAmount, credit: 0, description: 'AP cleared', currency },
                    { accountId: cashAccount.id, debit: 0, credit: netCash, description: 'Cash paid (net of WHT)', currency },
                    { accountId: whtPayableAccount.id, debit: 0, credit: wht, description: 'WHT withheld — payable to KRA', currency },
                ]
            });
        }

        return this.postJournalEntry({
            date: new Date(),
            description: `Payment for Invoice #${invoice.invoiceNumber} - ${invoice.vendor.name}`,
            reference: `PAY-${invoice.invoiceNumber}`,
            source: { invoiceId: invoice.id },
            lines: [
                { accountId: apAccount.id, debit: paymentAmount, credit: 0, currency },
                { accountId: cashAccount.id, debit: 0, credit: paymentAmount, currency }
            ]
        });
    }

    /**
     * AUTOMATION: Post Customer Payment to Ledger
     */
    static async postCustomerPayment(paymentId: string) {
        const payment = await prisma.customerPayment.findUnique({
            where: { id: paymentId },
            include: { customer: true, sale: true }
        });

        if (!payment) throw new Error("Customer payment not found");

        const reference = payment.sale
            ? `PMT-${payment.sale.invoiceNumber}`
            : `PMT-${payment.id.substring(0, 8)}`;

        // Idempotency: skip if already posted
        const existingPmtEntry = await (prisma as any).journalEntry.findFirst({ where: { reference } });
        if (existingPmtEntry) return existingPmtEntry;

        const cashAccount = await prisma.account.findFirst({ where: { code: '1000' } });
        const arAccount = await prisma.account.findFirst({ where: { code: '1200' } });

        if (!cashAccount || !arAccount) throw new Error("Missing Cash (1000) or AR (1200) Account");

        const currency = payment.currency || 'KES';

        return this.postJournalEntry({
            date: payment.paymentDate,
            description: `Payment from ${payment.customer.name}${payment.sale ? ` for Invoice #${payment.sale.invoiceNumber}` : ''}`,
            reference,
            lines: [
                { accountId: cashAccount.id, debit: payment.amount, credit: 0, currency },
                { accountId: arAccount.id, debit: 0, credit: payment.amount, currency }
            ]
        });
    }
}
