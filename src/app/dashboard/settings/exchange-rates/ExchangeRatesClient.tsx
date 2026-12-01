'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { PiCurrencyDollar, PiPlus, PiClockCounterClockwise, PiMagicWand, PiSpinner } from 'react-icons/pi';
import { useToast } from '@/components/ui/ToastProvider';

const CARD_STYLE: React.CSSProperties = { border: '1px solid rgba(0,0,0,0.09)' };
const INPUT_CLASS = "w-full rounded-[6px] px-3 py-[9px] text-[13px] text-gray-900 outline-none focus:ring-1 focus:ring-[#6366F1] transition-colors bg-white";
const INPUT_STYLE: React.CSSProperties = { border: '1px solid rgba(0,0,0,0.09)' };

interface Rate {
    id: string;
    currency: string;
    rate: number;
    effectiveDate: string;
    createdAt: string;
}

interface ForeignAccount {
    code: string;
    name: string;
    type: string;
    currency: string;
}

const CURRENCIES = ["USD", "EUR", "GBP", "UGX", "TZS"];

export function ExchangeRatesClient({ initialRates, foreignAccounts }: { initialRates: Rate[]; foreignAccounts: ForeignAccount[] }) {
    const { showToast } = useToast();
    const router = useRouter();
    const [rates, setRates] = useState<Rate[]>(initialRates);
    const [currency, setCurrency] = useState('USD');
    const [rate, setRate] = useState('');
    const [effectiveDate, setEffectiveDate] = useState(() => new Date().toISOString().split('T')[0]);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isFetchingLive, setIsFetchingLive] = useState(false);
    const [liveAsOf, setLiveAsOf] = useState<string | null>(null);

    const fetchLiveRate = async () => {
        setIsFetchingLive(true);
        setLiveAsOf(null);
        try {
            const res = await fetch(`/api/accounting/exchange-rates/live?currency=${currency}`);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Failed to fetch live rate');
            setRate(String(data.rate));
            setLiveAsOf(data.asOf);
            showToast(`Pulled current market rate for ${currency} — review it, then save`, 'success');
        } catch (err: any) {
            showToast(err.message || 'Error fetching live rate', 'error');
        } finally {
            setIsFetchingLive(false);
        }
    };

    const latestByCurrency = useMemo(() => {
        const map = new Map<string, Rate>();
        for (const r of rates) {
            if (!map.has(r.currency)) map.set(r.currency, r);
        }
        return map;
    }, [rates]);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const rateNum = Number(rate);
        if (!Number.isFinite(rateNum) || rateNum <= 0) {
            showToast('Enter a valid positive rate', 'error');
            return;
        }
        setIsSubmitting(true);
        try {
            const res = await fetch('/api/accounting/exchange-rates', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ currency, rate: rateNum, effectiveDate }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Failed to save rate');
            setRates(prev => [data, ...prev]);
            setRate('');
            showToast(`${currency} rate set — 1 ${currency} = KES ${rateNum.toLocaleString()}`, 'success');
            router.refresh();
        } catch (err: any) {
            showToast(err.message || 'Error saving rate', 'error');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <div className="space-y-6">
            {foreignAccounts.length > 0 && (
                <div className="bg-amber-50 rounded-[8px] px-4 py-3 text-[12.5px] text-amber-800" style={{ border: '1px solid rgba(217,119,6,0.2)' }}>
                    These accounts need a rate below before any transaction can post to them:{' '}
                    {foreignAccounts.map(a => `${a.code} ${a.name} (${a.currency})`).join(', ')}
                </div>
            )}

            <div className="bg-white rounded-[8px]" style={CARD_STYLE}>
                <div className="px-5 py-4 flex items-center gap-3" style={{ borderBottom: '1px solid rgba(0,0,0,0.07)' }}>
                    <PiPlus className="text-[20px] text-gray-400 shrink-0" />
                    <div>
                        <h2 className="text-[13px] font-[600] text-gray-900">Set a rate</h2>
                        <p className="text-[12px] text-gray-400 mt-0.5">
                            Adds a new rate — it doesn't overwrite history, so past transactions keep the rate that was in effect when they posted.
                        </p>
                    </div>
                </div>
                <form onSubmit={handleSubmit} className="px-5 py-4 flex flex-wrap items-end gap-3">
                    <div className="w-28">
                        <label className="block text-[11.5px] font-[500] text-gray-500 mb-1.5">Currency</label>
                        <select value={currency} onChange={e => { setCurrency(e.target.value); setLiveAsOf(null); }} className={INPUT_CLASS} style={INPUT_STYLE}>
                            {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                        </select>
                    </div>
                    <div className="w-44">
                        <label className="block text-[11.5px] font-[500] text-gray-500 mb-1.5">1 {currency} = KES</label>
                        <input type="number" step="0.01" min="0" required value={rate}
                            onChange={e => { setRate(e.target.value); setLiveAsOf(null); }}
                            placeholder="e.g. 155.00"
                            className={INPUT_CLASS} style={INPUT_STYLE} />
                    </div>
                    <div className="w-44">
                        <label className="block text-[11.5px] font-[500] text-gray-500 mb-1.5">Effective date</label>
                        <input type="date" required value={effectiveDate}
                            onChange={e => setEffectiveDate(e.target.value)}
                            className={INPUT_CLASS} style={INPUT_STYLE} />
                    </div>
                    <button type="button" onClick={fetchLiveRate} disabled={isFetchingLive}
                        className="h-[38px] px-4 rounded-[6px] text-[12.5px] font-[500] text-[#6366F1] bg-indigo-50 hover:bg-indigo-100 transition-colors disabled:opacity-60 flex items-center gap-1.5"
                        style={{ border: '1px solid rgba(99,102,241,0.25)' }}>
                        {isFetchingLive ? <PiSpinner className="animate-spin" /> : <PiMagicWand />}
                        {isFetchingLive ? 'Fetching…' : 'Use current market rate'}
                    </button>
                    <button type="submit" disabled={isSubmitting}
                        className="h-[38px] px-5 rounded-[6px] text-[12.5px] font-[500] text-white bg-[#6366F1] hover:bg-indigo-600 transition-colors disabled:opacity-60">
                        {isSubmitting ? 'Saving…' : 'Save rate'}
                    </button>
                    {liveAsOf && (
                        <p className="w-full text-[11.5px] text-gray-400">
                            Pulled from the market a moment ago (as of {new Date(liveAsOf).toLocaleString()}) — confirm it looks right, then save.
                        </p>
                    )}
                </form>
            </div>

            <div className="bg-white rounded-[8px]" style={CARD_STYLE}>
                <div className="px-5 py-4 flex items-center gap-3" style={{ borderBottom: '1px solid rgba(0,0,0,0.07)' }}>
                    <PiCurrencyDollar className="text-[20px] text-gray-400 shrink-0" />
                    <div>
                        <h2 className="text-[13px] font-[600] text-gray-900">Current rates</h2>
                        <p className="text-[12px] text-gray-400 mt-0.5">The latest rate for each currency — this is what new postings use</p>
                    </div>
                </div>
                <div className="px-5 py-4">
                    {latestByCurrency.size === 0 ? (
                        <p className="text-[12.5px] text-gray-400">No rates set yet.</p>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {Array.from(latestByCurrency.values()).map(r => (
                                <div key={r.currency} className="flex items-center justify-between rounded-[6px] px-4 py-3" style={INPUT_STYLE}>
                                    <span className="text-[13px] font-[600] text-gray-900">{r.currency}</span>
                                    <span className="text-[13px] font-mono text-gray-700">KES {Number(r.rate).toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </div>

            <div className="bg-white rounded-[8px]" style={CARD_STYLE}>
                <div className="px-5 py-4 flex items-center gap-3" style={{ borderBottom: '1px solid rgba(0,0,0,0.07)' }}>
                    <PiClockCounterClockwise className="text-[20px] text-gray-400 shrink-0" />
                    <h2 className="text-[13px] font-[600] text-gray-900">History</h2>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full text-left">
                        <thead>
                            <tr style={{ borderBottom: '1px solid rgba(0,0,0,0.07)' }}>
                                {['Currency', 'Rate (KES)', 'Effective', 'Set on'].map(h => (
                                    <th key={h} className="px-5 py-2 text-[10.5px] font-[500] text-gray-400 uppercase tracking-[0.06em]">{h}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {rates.map(r => (
                                <tr key={r.id} style={{ borderBottom: '1px solid rgba(0,0,0,0.05)' }}>
                                    <td className="px-5 py-2.5 text-[12.5px] font-[600] text-gray-900">{r.currency}</td>
                                    <td className="px-5 py-2.5 text-[12.5px] font-mono text-gray-700">{Number(r.rate).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                    <td className="px-5 py-2.5 text-[12.5px] text-gray-500">{new Date(r.effectiveDate).toLocaleDateString()}</td>
                                    <td className="px-5 py-2.5 text-[12.5px] text-gray-400">{new Date(r.createdAt).toLocaleDateString()}</td>
                                </tr>
                            ))}
                            {rates.length === 0 && (
                                <tr><td colSpan={4} className="px-5 py-6 text-center text-[12.5px] text-gray-400">No rates recorded yet</td></tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
}
