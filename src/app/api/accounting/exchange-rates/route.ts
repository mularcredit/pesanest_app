import { auth } from "@/auth";
import prisma from "@/lib/prisma";
import { NextResponse } from "next/server";

async function requireAdmin(session: any) {
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const user = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { role: true, customRole: { select: { isSystem: true } } }
    });
    if (user?.role !== 'SYSTEM_ADMIN' && !user?.customRole?.isSystem) {
        return NextResponse.json({ error: "System Admins only" }, { status: 403 });
    }
    return null;
}

// GET: full rate history, newest first — the UI derives "current rate per
// currency" by taking the first row it sees for each currency.
export async function GET() {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rates = await (prisma as any).exchangeRate.findMany({
        orderBy: { effectiveDate: 'desc' },
        take: 200,
    });
    return NextResponse.json(rates);
}

// POST: record a new rate. Append-only — never edits a past rate, so
// transactions already posted keep whatever rate was in effect at the time.
export async function POST(req: Request) {
    const session = await auth();
    const denied = await requireAdmin(session);
    if (denied) return denied;

    const body = await req.json();
    const currency = (body.currency || '').toUpperCase().trim();
    const rate = Number(body.rate);
    const effectiveDate = body.effectiveDate ? new Date(body.effectiveDate) : new Date();

    if (!currency || currency === 'KES') {
        return NextResponse.json({ error: "Currency is required and must not be KES" }, { status: 400 });
    }
    if (!Number.isFinite(rate) || rate <= 0) {
        return NextResponse.json({ error: "Rate must be a positive number (KES per 1 unit of currency)" }, { status: 400 });
    }

    const created = await (prisma as any).exchangeRate.create({
        data: { currency, rate, effectiveDate, createdBy: (session as any).user?.id }
    });

    await (prisma as any).auditLog.create({
        data: {
            actorId: (session as any).user?.id,
            actorEmail: (session as any).user?.email,
            action: 'EXCHANGE_RATE_SET',
            entity: 'ExchangeRate',
            entityId: created.id,
            after: { currency, rate, effectiveDate },
        }
    });

    return NextResponse.json(created);
}
