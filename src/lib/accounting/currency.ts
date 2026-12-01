/**
 * Shared currency-conversion logic for journal posting. Used by both
 * AccountingEngine.postJournalEntry (accounting-engine.ts) and postGL
 * (wallet-gl.ts) — the two low-level places a JournalLine actually gets
 * written — so a foreign-currency line behaves identically no matter which
 * path posted it.
 *
 * Contract: a caller may tag any line with `currency`. If it's KES (or
 * omitted), the line passes through untouched. If it's anything else, the
 * number the caller passed for debit/credit is read as the REAL amount in
 * that currency (e.g. the actual USD figure), and this converts it to its
 * KES equivalent using the latest configured rate as of `asOf` — the KES
 * figure is what gets stored in debit/credit (so balance checks and every
 * report that sums them still work in one currency), while the original
 * figure, currency, and rate used are preserved on the line for display and
 * for reconciliation against a real foreign-currency bank statement.
 */

type Client = { exchangeRate: { findFirst: (args: any) => Promise<{ rate: number } | null> } };

export interface RawLine {
    accountId: string;
    debit: number;
    credit: number;
    description?: string;
    costCentreId?: string;
    currency?: string;
}

export interface ConvertedLine {
    accountId: string;
    debit: number;
    credit: number;
    description?: string;
    costCentreId?: string;
    currency: string;
    foreignAmount: number | null;
    exchangeRate: number | null;
}

/** Latest rate (KES per 1 unit of `currency`) in effect on or before `asOf`. */
export async function getExchangeRate(client: Client, currency: string, asOf: Date): Promise<number> {
    const rate = await client.exchangeRate.findFirst({
        where: { currency, effectiveDate: { lte: asOf } },
        orderBy: { effectiveDate: 'desc' },
    });
    if (!rate) {
        throw new Error(
            `No exchange rate configured for ${currency} on or before ${asOf.toDateString()}. ` +
            `Set one in Settings → Exchange Rates before posting a ${currency} transaction.`
        );
    }
    return rate.rate;
}

/** Converts every foreign-currency line to its KES equivalent for storage. */
export async function convertLinesToKes(
    client: Client,
    lines: RawLine[],
    asOf: Date
): Promise<ConvertedLine[]> {
    const rateCache = new Map<string, number>();

    const out: ConvertedLine[] = [];
    for (const line of lines) {
        const currency = line.currency || 'KES';
        if (currency === 'KES') {
            out.push({ ...line, currency: 'KES', foreignAmount: null, exchangeRate: null });
            continue;
        }

        if (!rateCache.has(currency)) {
            rateCache.set(currency, await getExchangeRate(client, currency, asOf));
        }
        const rate = rateCache.get(currency)!;

        const foreignAmount = line.debit > 0 ? line.debit : line.credit;
        out.push({
            accountId: line.accountId,
            debit: line.debit > 0 ? line.debit * rate : 0,
            credit: line.credit > 0 ? line.credit * rate : 0,
            description: line.description,
            costCentreId: line.costCentreId,
            currency,
            foreignAmount,
            exchangeRate: rate,
        });
    }
    return out;
}
