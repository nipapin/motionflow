"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Captions, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Stats } from "@/lib/cep-stats";

const hosts = { PPRO: "Premiere Pro", AEFT: "After Effects", any: "Either app" };
const when = (ms: number) => new Date(ms).toLocaleString();

function captionFindings(log: string) {
  const flags = new Set(log.split("\n"));
  const notes: string[] = [];
  if (flags.has("layer=mogrt")) return ["This layer uses a MOGRT."];
  if (!flags.has("layer=native")) return ["No matching native caption layer available for this check."];
  if (flags.has("track=muted") || flags.has("clip=disabled")) notes.push("Track output or the clip is disabled.");
  if (flags.has("scale=zero")) notes.push("Caption scale is zero.");
  if (flags.has("overlap=another-native")) notes.push("Another caption effect is enabled at the checked time.");
  if (flags.has("panel-target=different")) notes.push("The panel is linked to a different clip.");
  if (flags.has("clock=shifted")) notes.push("The effect and panel clocks differ by more than one 60 fps frame.");
  if (flags.has("lookup=different")) notes.push("The saved editor data differs from the render packet.");
  if (!flags.has("packet=readable") || !flags.has("editor=readable")) notes.push("One or both caption data files could not be checked.");
  if (flags.has("samples=different") || flags.has("active-cue=different")) notes.push("The panel and render packet disagree on at least one cue.");
  if (flags.has("samples=same")) notes.push("Sampled cues match the render packet.");
  if (flags.has("samples=partial")) notes.push("Only some sampled cues could be checked.");
  if (flags.has("checked-at=sample")) notes.push("Checked inside the clip without moving the playhead.");
  return notes;
}

function Snapshot({ report, title }: { report: Stats["errors"][number]; title?: string }) {
  const m = report.metrics;
  const logs = Object.entries(report.logs ?? {});
  const layer = report.logs?.["captions-layer.log"];
  const findings = layer ? captionFindings(layer) : [];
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
      {title ?? (report.trigger === "request" ? "Requested report" : report.action + " · " + report.kind)} · {when(report.receivedAt)}
    </summary>
    {findings.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-4">
      {findings.map(note => <li key={note}>{note}</li>)}
    </ul>}
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows.map(([key, value]) => <div key={key} className="contents">
        <dt className="text-muted-foreground">{key}</dt><dd className="break-words">{value}</dd>
      </div>)}
    </dl>
    {logs.length > 0 ? <div className="mt-3 space-y-1">
      <p className="font-medium">Download filtered Captions logs</p>
      {logs.map(([file, text]) => <div key={file}>
        <a download={file} className="underline underline-offset-2"
          href={"data:text/plain;charset=utf-8," + encodeURIComponent(text + "\n")}>{file}</a>
        {file === "captions-layer.log" && <pre className="my-1 whitespace-pre-wrap rounded bg-muted p-2">{text}</pre>}
      </div>)}
    </div> : <p className="mt-2 text-muted-foreground">No log files attached to this report.</p>}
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
  const load = useCallback(async (action?: { host: string; captions?: true } | { cancel: string }) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url, {
        signal: controller.signal, cache: "no-store",
        ...(action ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) } : {}),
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
    setStats(undefined);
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
        {stats?.pending ? (
          <Button type="button" size="sm" variant="outline" disabled={busy}
            onClick={() => void load({ cancel: stats.pending!.id })}>Stop waiting</Button>
        ) : <>
          {host === "PPRO" && <Button type="button" size="sm" disabled={busy || !stats}
            onClick={() => void load({ host, captions: true })}>
            <Captions aria-hidden className="size-3.5" /> Request Captions logs
          </Button>}
          <Button type="button" size="sm" variant={host === "PPRO" ? "outline" : "default"}
            disabled={busy || !stats} onClick={() => void load({ host })}>Request report</Button>
        </>}
        <Button type="button" size="sm" variant="outline" aria-label="Refresh diagnostics" disabled={busy} onClick={() => void load()}><RefreshCw className="size-3.5" /></Button>
      </div>
      <p className="text-muted-foreground" role="status">{stats?.pending
        ? (stats.pending.preview ? "Device responded. Waiting for a caption layer" :
          stats.pending.captions ? "Waiting for a compatible Premiere panel" : "Waiting for " + hosts[stats.pending.host]) +
          " until " + when(stats.pending.expiresAt) + ". You can close this view."
        : host === "PPRO"
          ? "Captions checks run in the background for up to 24 hours. No clip selection or new transcription needed. Requires an updated, signed-in panel with sharing enabled."
          : "Request one snapshot from a signed-in panel with diagnostic sharing enabled."}</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {stats?.pending?.preview && <Snapshot report={stats.pending.preview} title="Device response · waiting for layer" />}
      {stats?.requested && <Snapshot report={stats.requested} title={stats.pending ? "Previous report" : undefined} />}
      {stats?.errors.map(report => <Snapshot key={String(report.receivedAt) + report.metrics.host + (report.trigger === "error" ? report.action : "")} report={report} />)}
      {stats && !stats.pending && !stats.requested && !stats.errors.length && <p className="text-muted-foreground">No reports in the last seven days.</p>}
    </div>}
  </div>;
}
