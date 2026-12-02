import type { RequestLogEvent } from '@gateway/shared';

interface LiveLogTableProps {
  logs: RequestLogEvent[];
}

function statusPillClass(code: number) {
  if (code >= 200 && code < 300) {
    return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30';
  }
  if (code === 429) {
    return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
  }
  if (code >= 500) {
    return 'bg-rose-500/15 text-rose-400 border-rose-500/30';
  }
  return 'bg-slate-700/40 text-slate-300 border-slate-600/40';
}

export function LiveLogTable({ logs }: LiveLogTableProps) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-white">
            Live Request Stream
          </h3>
          <p className="text-xs text-slate-400">
            Real-time gateway telemetry streamed via Redis Pub/Sub + SSE
          </p>
        </div>
        <span className="text-xs text-slate-400">
          Showing latest {logs.length} requests
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-800 text-slate-400">
            <tr>
              <th className="py-2 pr-3 font-medium">Time</th>
              <th className="py-2 pr-3 font-medium">Tenant</th>
              <th className="py-2 pr-3 font-medium">Method & Path</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 pr-3 font-medium">Latency</th>
              <th className="py-2 pr-3 font-medium">Circuit</th>
              <th className="py-2 font-medium">Note</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {logs.map((log) => (
              <tr
                key={`${log.request_id}-${log.created_at}`}
                className="hover:bg-slate-800/30"
              >
                <td className="whitespace-nowrap py-2 pr-3 font-mono text-slate-400">
                  {new Date(log.created_at).toLocaleTimeString()}
                </td>
                <td className="whitespace-nowrap py-2 pr-3 text-slate-200">
                  {log.tenant_name || 'Unauthenticated'}
                </td>
                <td className="whitespace-nowrap py-2 pr-3 font-mono text-sky-300">
                  <span className="mr-1.5 font-semibold text-slate-300">
                    {log.method}
                  </span>
                  {log.path}
                </td>
                <td className="whitespace-nowrap py-2 pr-3">
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${statusPillClass(
                      log.status_code
                    )}`}
                  >
                    {log.status_code}
                  </span>
                </td>
                <td className="whitespace-nowrap py-2 pr-3 font-mono text-slate-300">
                  {log.latency_ms.toFixed(1)} ms
                </td>
                <td className="whitespace-nowrap py-2 pr-3 text-slate-400">
                  {log.circuit_state}
                </td>
                <td className="max-w-xs truncate py-2 text-slate-400">
                  {log.error_message || '—'}
                </td>
              </tr>
            ))}
            {logs.length === 0 && (
              <tr>
                <td
                  colSpan={7}
                  className="py-8 text-center text-xs text-slate-500"
                >
                  Waiting for requests... Send traffic to{' '}
                  <code>http://localhost:8080/api/orders</code> with{' '}
                  <code>X-API-Key</code>.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
