import { useEffect, useState } from 'react';
import { harnessHooks } from '../../harness/wiring';
import type { HookDiagnostic } from '../../harness/hooks';

export function HookDiagnostics() {
  const [rows, setRows] = useState<readonly HookDiagnostic[]>([]);
  useEffect(() => {
    const timer = setInterval(() => setRows([...harnessHooks().diagnostics()]), 1_000);
    setRows([...harnessHooks().diagnostics()]);
    return () => clearInterval(timer);
  }, []);

  if (rows.length === 0) {
    return <p>No hook executions recorded yet. Hooks run at tool, model, MCP, and sub-agent boundaries; executions appear here after the first gated operation.</p>;
  }
  return (
    <div>
      <table>
        <thead>
          <tr>
            <th>Hook</th>
            <th>Event</th>
            <th>Matched</th>
            <th>Decision</th>
            <th>Duration</th>
            <th>Failure</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${row.hookId}-${row.at}-${index}`}>
              <td>{row.hookId}</td>
              <td>{row.event}</td>
              <td>{row.matched ? 'yes' : 'no'}</td>
              <td>{row.decision}</td>
              <td className="tabular-nums">{row.durationMs}ms</td>
              <td>{row.failure ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
