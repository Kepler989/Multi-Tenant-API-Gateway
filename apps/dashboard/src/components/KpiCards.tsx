import type { AnalyticsSummary } from '@gateway/shared';
import { Activity, AlertTriangle, Gauge, ShieldAlert } from 'lucide-react';

interface KpiCardsProps {
  summary: AnalyticsSummary | null;
}

export function KpiCards({ summary }: KpiCardsProps) {
  const cards = [
    {
      label: 'Total Requests',
      value: summary ? summary.total_requests.toLocaleString() : '—',
      sub: summary ? `${summary.rps} req/sec avg` : 'Loading...',
      icon: Activity,
      accent: 'text-sky-400 bg-sky-500/10 border-sky-500/20',
    },
    {
      label: 'p95 Latency',
      value: summary ? `${summary.p95_latency_ms} ms` : '—',
      sub: summary
        ? `p50: ${summary.p50_latency_ms}ms · p99: ${summary.p99_latency_ms}ms`
        : 'Loading...',
      icon: Gauge,
      accent: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
    },
    {
      label: 'Rate Limited (429)',
      value: summary ? summary.rate_limited_count.toLocaleString() : '—',
      sub: summary ? `${summary.rate_limited_rate}% of traffic` : 'Loading...',
      icon: ShieldAlert,
      accent: 'text-amber-400 bg-amber-500/10 border-amber-500/20',
    },
    {
      label: 'Upstream Error Rate',
      value: summary ? `${summary.error_rate}%` : '—',
      sub: summary ? `Avg latency ${summary.avg_latency_ms} ms` : 'Loading...',
      icon: AlertTriangle,
      accent: 'text-rose-400 bg-rose-500/10 border-rose-500/20',
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <div
            key={card.label}
            className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 shadow-sm"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
                {card.label}
              </span>
              <span className={`rounded-lg border p-1.5 ${card.accent}`}>
                <Icon className="h-4 w-4" />
              </span>
            </div>
            <div className="mt-3 text-2xl font-bold text-white">
              {card.value}
            </div>
            <div className="mt-1 text-xs text-slate-400">{card.sub}</div>
          </div>
        );
      })}
    </div>
  );
}
