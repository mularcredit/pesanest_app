import { auth } from "@/auth";
import { redirect } from "next/navigation";
import prisma from "@/lib/prisma";
import { ExchangeRatesClient } from "./ExchangeRatesClient";

export const dynamic = 'force-dynamic';

export default async function ExchangeRatesPage() {
    const session = await auth();
    if (!session?.user) return redirect("/login");

    const rates = await (prisma as any).exchangeRate.findMany({
        orderBy: { effectiveDate: 'desc' },
        take: 200,
    });

    const foreignAccounts = await prisma.account.findMany({
        where: { currency: { not: 'KES' }, isArchived: false },
        select: { code: true, name: true, type: true, currency: true },
        orderBy: { code: 'asc' },
    });

    return (
        <div className="space-y-6 pb-24 max-w-3xl">
            <div>
                <h1 className="text-[20px] font-[600] text-gray-900 tracking-tight">Exchange Rates</h1>
                <p className="text-[12.5px] text-gray-400 mt-0.5">
                    Set how many KES one unit of a foreign currency is worth. Any account marked with
                    that currency — e.g. a USD equity or bank account — converts through the latest rate
                    set here whenever a transaction posts to it.
                </p>
            </div>
            <ExchangeRatesClient
                initialRates={JSON.parse(JSON.stringify(rates))}
                foreignAccounts={foreignAccounts}
            />
        </div>
    );
}
