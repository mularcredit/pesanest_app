import { auth } from '@/auth';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import prisma from '@/lib/prisma';
import { BankReconciliationClient } from '@/components/accounting/BankReconciliationClient';
import { BankAccountPicker } from './BankAccountPicker';
import { statementOwnerFilter, nativeDebitCredit } from '@/lib/accounting/reconcilable-accounts';

const CARD_STYLE: React.CSSProperties = { border: '1px solid rgba(0,0,0,0.09)' };

export default async function BankReconciliationPage({
    searchParams,
}: {
    searchParams: Promise<{ bankAccountId?: string; statementLineId?: string }>;
}) {
    const session = await auth();
    if (!session?.user) return redirect("/login");

    const { bankAccountId: requestedId, statementLineId } = await searchParams;

    const [bankRows, paybillRows, walletRows, paystackRows] = await Promise.all([
        prisma.bankAccount.findMany({
            where: { isActive: true },
            select: { id: true, name: true, bankName: true, currency: true, glAccountId: true },
            orderBy: { name: 'asc' },
        }),
        prisma.paybillAccount.findMany({
            where: { isActive: true },
            select: { id: true, name: true, paybillNumber: true, glAccountId: true },
            orderBy: { name: 'asc' },
        }),
        prisma.wallet.findMany({
            where: { glAccountId: { not: null } },
            select: { id: true, currency: true, glAccountId: true },
        }),
        prisma.paystackAccount.findMany({
            where: { isActive: true },
            select: { id: true, name: true, currency: true, glAccountId: true },
        }),
    ]);

    const accounts = [
        ...bankRows.map(b => ({ id: b.id, kind: 'BANK' as const, label: `${b.name} — ${b.bankName}`, currency: b.currency, glAccountId: b.glAccountId })),
        ...paybillRows.map(p => ({ id: p.id, kind: 'PAYBILL' as const, label: `${p.name} — ${p.paybillNumber}`, currency: 'KES', glAccountId: p.glAccountId })),
        ...walletRows.map(w => ({ id: w.id, kind: 'WALLET' as const, label: 'Fahari Wallet', currency: w.currency, glAccountId: w.glAccountId! })),
        ...paystackRows.map(p => ({ id: p.id, kind: 'PAYSTACK' as const, label: p.name, currency: p.currency, glAccountId: p.glAccountId })),
    ];

    if (accounts.length === 0) {
        return (
            <div className="space-y-6 pb-24">
                <div>
                    <h1 className="text-[20px] font-[600] text-gray-900 tracking-tight">Bank Reconciliation</h1>
                </div>
                <div className="bg-white rounded-[8px] py-16 flex flex-col items-center text-center gap-2" style={CARD_STYLE}>
                    <p className="text-[13px] font-[500] text-gray-900">No bank or paybill accounts set up yet</p>
                    <p className="text-[12px] text-gray-400 max-w-sm">
                        Reconciliation runs against a specific account's ledger. Add one from Transfers first.
                    </p>
                    <Link href="/dashboard/transfers"
                        className="mt-2 px-4 py-2 rounded-[6px] text-[12.5px] font-[500] text-white bg-[#6366F1] hover:bg-indigo-600 transition-colors">
                        Go to Transfers
                    </Link>
                </div>
            </div>
        );
    }

    const account = accounts.find(a => a.id === requestedId) || accounts[0];

    // POSTED and VOID both count here: voiding posts an equal-and-opposite
    // reversal rather than erasing the entry, so excluding the voided original
    // would count that reversal's correction twice.
    //
    // Summed via nativeDebitCredit, not a DB-side aggregate — for a
    // non-KES account the balance needs to read in that account's real
    // currency (foreignAmount), not the KES-equivalent debit/credit.
    const glBalanceLines = await prisma.journalLine.findMany({
        where: { accountId: account.glAccountId, entry: { status: { in: ['POSTED', 'VOID'] } } },
        select: { debit: true, credit: true, foreignAmount: true },
    });
    const glBalance = glBalanceLines.reduce((sum, l) => {
        const { debit, credit } = nativeDebitCredit(l);
        return sum + (debit - credit);
    }, 0);

    // Same "still open" definition the reconciliation API uses: a GL line whose
    // entry has no ReconciliationMatch yet — scoped to matches made against
    // THIS account. A transfer entry (e.g. ABSA -> Paybill) has one line on
    // each of two different reconcilable accounts; matching its ABSA leg
    // must not also hide its Paybill leg from Paybill's own reconciliation.
    const [glLines, matchedEntryIds, unmatchedStatementLines] = await Promise.all([
        prisma.journalLine.findMany({
            // No take/limit here — this must match the unbounded query the
            // /reconciliation API route runs on refresh. A cap here previously
            // silently hid older unmatched entries past the Nth most recent
            // once an account passed that many unmatched lines (a real cause
            // of "it's in the General Ledger but not in the books column"
            // reports), without any indication to the user that more existed.
            where: { accountId: account.glAccountId, entry: { status: 'POSTED' } },
            include: { entry: { select: { id: true, entryNumber: true, date: true, description: true, reference: true } } },
            orderBy: { entry: { date: 'desc' } },
        }),
        prisma.reconciliationMatch.findMany({
            where: { statementLine: { statement: statementOwnerFilter(account.id) } },
            select: { journalEntryId: true },
        }),
        prisma.bankStatementLine.findMany({
            where: { isMatched: false, statement: statementOwnerFilter(account.id) },
            orderBy: { transactionDate: 'asc' },
        }),
    ]);

    const matchedSet = new Set(matchedEntryIds.map(m => m.journalEntryId));
    const unmatchedGlLines = glLines.filter(l => !matchedSet.has(l.entryId));

    const rawDrafts = await prisma.reconciliationDraft.findMany({
        where: statementOwnerFilter(account.id),
        orderBy: { updatedAt: 'desc' },
    });
    const draftLineIds = Array.from(new Set(rawDrafts.flatMap(d => d.statementLineIds)));
    const draftLines = draftLineIds.length
        ? await prisma.bankStatementLine.findMany({ where: { id: { in: draftLineIds }, isMatched: false } })
        : [];
    const draftLineMap = new Map(draftLines.map(l => [l.id, l]));
    const initialDrafts = rawDrafts.map(d => ({
        id: d.id,
        label: d.label,
        createdAt: d.createdAt.toISOString(),
        originalCount: d.statementLineIds.length,
        lines: d.statementLineIds
            .map(id => draftLineMap.get(id))
            .filter((l): l is NonNullable<typeof l> => !!l)
            .map(l => {
                const credit = Number(l.credit);
                const debit = Number(l.debit);
                return {
                    id: l.id,
                    date: l.transactionDate.toISOString(),
                    description: l.description,
                    amount: credit > 0 ? credit : -debit,
                    statementId: l.statementId,
                };
            }),
    }));

    return (
        <div className="space-y-6 pb-24">
            <div className="flex items-start justify-between pb-5 flex-wrap gap-3"
                style={{ borderBottom: '1px solid rgba(0,0,0,0.07)' }}>
                <div>
                    <h1 className="text-[20px] font-[600] text-gray-900 tracking-tight">Bank Reconciliation</h1>
                    <p className="text-[12.5px] text-gray-400 mt-0.5">
                        Match a bank statement import against the General Ledger
                    </p>
                </div>
                <div className="flex items-center gap-3">
                    <BankAccountPicker accounts={accounts} value={account.id} />
                    <Link href={`/dashboard/accounting/reconciliation/history?bankAccountId=${account.id}`}
                        className="flex items-center gap-1.5 px-3 py-[9px] rounded-[6px] text-[12.5px] font-[500] text-gray-600 bg-white hover:bg-gray-50 transition-colors shrink-0"
                        style={CARD_STYLE}>
                        History
                    </Link>
                    <div className="bg-white rounded-[8px] px-5 py-3 text-right shrink-0" style={CARD_STYLE}>
                        <p className="text-[10.5px] font-[500] text-gray-400 uppercase tracking-[0.06em] mb-1">GL Balance</p>
                        <p className="text-[20px] font-[600] text-gray-900">
                            {account.currency} {glBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </p>
                    </div>
                </div>
            </div>

            <BankReconciliationClient
                key={account.id}
                bankAccountId={account.id}
                glBalance={glBalance}
                currency={account.currency}
                journalLines={unmatchedGlLines.map(line => {
                    const { debit, credit } = nativeDebitCredit(line);
                    return {
                        id: line.id,
                        entryId: line.entryId,
                        date: line.entry.date.toISOString(),
                        description: line.entry.description,
                        reference: line.entry.reference || '',
                        debit,
                        credit,
                        amount: debit > 0 ? debit : -credit,
                    };
                })}
                initialStatementLines={unmatchedStatementLines.map(l => {
                    const credit = Number(l.credit);
                    const debit = Number(l.debit);
                    return {
                        id: l.id,
                        date: l.transactionDate.toISOString(),
                        description: l.description,
                        amount: credit > 0 ? credit : -debit,
                        statementId: l.statementId,
                    };
                })}
                initialDrafts={initialDrafts}
                initialSelectedStatementLineId={statementLineId}
            />
        </div>
    );
}
