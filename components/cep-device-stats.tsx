"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Stats } from "@/lib/cep-stats";

const hosts = { PPRO: "Premiere Pro", AEFT: "After Effects", any: "Either app" };
const when = (ms: number) => new Date(ms).toLocaleString();

function Snapshot({ report }: { report: Stats["errors"][number] }) {
  const m = report.metrics;
  const rows = [
    ["Panel", m.version + " · " + m.host + " " + m.hostVersion],
    ["System", m.platform + " " + m.osVersion + " · " + m.arch + " · " + m.cores + " logical CPUs"],
    ["Memory", m.freeMB + " MB free of " + m.ramMB + " MB · process " + (m.processMB || "unknown") + (m.processMB ? " MB" : "")],
    ["Panel session", m.sessionSeconds + " s · " + m.errors + " errors · Node " + m.nodeVersion],
    ["Adobe calls", m.hostCalls + " total · " + m.hostFailed + " failed · " + m.hostSlow + " ≥ 500 ms · max " + m.hostMaxMs + " ms"],
    ["Captions", m.captionCalls + " calls · " + m.timeReads + " playhead reads · max " + m.timeMaxMs + " ms"],
  ];
  if (m.renderer !== "none") {
    rows.push(["Caption GPU log", String(m.renderer).toUpperCase() + " · " + m.gpuStatus +
      (m.gpuReason !== "none" ? " (" + m.gpuReason + ")" : "")]);
    if (!["missing", "unavailable"].includes(String(m.gpuStatus))) rows.push(["Log entries",
      m.gpuReady + " ready · " + m.gpuFallback + " fallback · " + m.gpuErrors + " render errors · modified " + m.gpuAgeMinutes + " min before report"]);
  }
  return <details className="rounded-md border bg-background/40 p-2" open={report.trigger === "request"}>
    <summary className="cursor-pointer font-medium">
      {report.trigger === "request" ? "Requested report" : report.action + " · " + report.kind} · {when(report.receivedAt)}
    </summary>
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows.map(([key, value]) => <div key={key} className="contents">
        <dt className="text-muted-foreground">{key}</dt><dd className="break-words">{value}</dd>
      </div>)}
    </dl>
  </details>;
}

export function CepDeviceStats({ authorId, userId, deviceId }: { authorId: number; userId: string | number; deviceId: string }) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState("PPRO");
  const [stats, setStats] = useState<Stats>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const url = "/api/admin/cep-stats?" + new URLSearchParams({
    author_id: String(authorId), user_id: String(userId), device_id: deviceId,
  });
  const load = useCallback(async (target?: string) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url, {
        signal: controller.signal, cache: "no-store",
        ...(target ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ host: target }) } : {}),
      });
      if (!res.ok && res.status !== 409 && res.status !== 429) throw new Error();
      const data: Stats = await res.json();
      if (controller.signal.aborted) return;
      setStats(data);
      if (res.status === 429) setError("Wait one minute between requests.");
    } catch {
      if (!controller.signal.aborted) setError("Could not access device diagnostics. Refresh and try again.");
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }, [url]);
  useEffect(() => {
    if (!open) return;
    void load();
    return () => { active.current?.abort(); active.current = null; };
  }, [load, open]);
  useEffect(() => {
    if (!open || !stats?.pending) return;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 15000);
    return () => clearInterval(timer);
  }, [load, open, stats?.pending]);
  return <div className="mt-2 text-xs">
    <button type="button" className="inline-flex items-center gap-1.5 font-medium hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Activity className="size-3.5" aria-hidden /> Device diagnostics
    </button>
    {open && <div className="mt-2 space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Adobe app" className="rounded border bg-background p-2" disabled={!!stats?.pending} value={stats?.pending?.host ?? host} onChange={event => setHost(event.target.value)}>
          {Object.entries(hosts).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <Button type="button" size="sm" disabled={busy || !stats || !!stats.pending} onClick={() => void load(host)}>
          {stats?.pending ? "Requested" : "Request report"}
        </Button>
        <Button type="button" size="sm" variant="outline" aria-label="Refresh diagnostics" disabled={busy} onClick={() => void load()}><RefreshCw className="size-3.5" /></Button>
      </div>
      <p className="text-muted-foreground" role="status">{stats?.pending
        ? "Waiting for " + hosts[stats.pending.host] + " until " + when(stats.pending.expiresAt) + "."
        : "One report from the signed-in panel. Requires an updated panel with diagnostic sharing enabled."}</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {stats?.requested && <Snapshot report={stats.requested} />}
      {stats?.errors.map(report => <Snapshot key={String(report.receivedAt) + report.metrics.host + (report.trigger === "error" ? report.action : "")} report={report} />)}
      {stats && !stats.requested && !stats.errors.length && <p className="text-muted-foreground">No reports in the last seven days.</p>}
    </div>}
  </div>;
}
