import { auth } from "@/auth";
import { NextResponse } from "next/server";

// Free, no-API-key FX rate source. Returns how many units of every other
// currency equal 1 unit of the requested base — e.g. base=USD gives
// rates.KES = how many KES for 1 USD, which is exactly the "KES per 1 unit
// of currency" figure Exchange Rates stores.
const SOURCE_URL = (base: string) => `https://open.er-api.com/v6/latest/${base}`;

export async function GET(req: Request) {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const currency = (searchParams.get('currency') || '').toUpperCase().trim();
    if (!currency || currency === 'KES') {
        return NextResponse.json({ error: "Pass a currency other than KES" }, { status: 400 });
    }

    try {
        const res = await fetch(SOURCE_URL(currency), { cache: 'no-store' });
        if (!res.ok) throw new Error(`Rate provider returned ${res.status}`);
        const data = await res.json();

        const rate = data?.rates?.KES;
        if (!rate || typeof rate !== 'number') {
            return NextResponse.json({ error: `No KES rate available for ${currency}` }, { status: 502 });
        }

        return NextResponse.json({
            currency,
            rate,
            asOf: data.time_last_update_utc || new Date().toISOString(),
            source: 'open.er-api.com',
        });
    } catch (err: any) {
        return NextResponse.json({ error: `Couldn't reach the rate provider: ${err.message}` }, { status: 502 });
    }
}
