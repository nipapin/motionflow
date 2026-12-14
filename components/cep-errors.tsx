"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Copy, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorGuidance } from "@/lib/cep-error-guidance";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  copyPayload,
  groupReports,
  reviewLabels,
  statusLabels,
  type Batch,
  type ErrorGroup,
  type Report,
  type Review,
  type ReviewStatus,
} from "@/lib/cep-errors-shared";

const endpoint = "/api/admin/cep-errors";
const select = "h-9 min-w-0 rounded-md border border-border bg-background px-2 text-sm text-foreground";
const timestamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Kaliningrad",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const date = (value: string) => timestamp.format(new Date(value));

function CopyButton({ groups, onlyNew, label }: { groups: ErrorGroup[]; onlyNew: boolean; label: string }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState("");
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(id);
  }, [copied]);

  async function copy() {
    const text = copyPayload(groups, onlyNew);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setManual(text);
    }
  }
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="shadow-none"
        onClick={copy}
        disabled={!groups.length || (onlyNew && !groups.some((g) => g.pending))}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        <span aria-live="polite">{copied ? "Copied" : label}</span>
      </Button>
      <Dialog
        open={!!manual}
        onOpenChange={(open) => {
          if (!open) setManual("");
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy reports</DialogTitle>
            <DialogDescription>
              Clipboard access is unavailable. Select the JSON and copy it manually.
            </DialogDescription>
          </DialogHeader>
          <textarea
            readOnly
            aria-label="Report JSON"
            className="h-64 w-full rounded-md border p-3 font-mono text-xs"
            value={manual}
            onFocus={(e) => e.currentTarget.select()}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function Status({ group }: { group: ErrorGroup }) {
  const tone =
    group.status === "fixed"
      ? "text-emerald-800 dark:text-emerald-300"
      : ["bug", "reopened"].includes(group.status)
        ? "text-red-700 dark:text-red-300"
        : "";
  return <span className={tone}>{statusLabels[group.status]}</span>;
}

function GroupDialog({
  group,
  close,
  saved,
}: {
  group: ErrorGroup;
  close: () => void;
  saved: (review: Review) => void;
}) {
  const [status, setStatus] = useState<ReviewStatus>(
    group.status === "reopened" ? "investigating" : (group.review?.status ?? "investigating"),
  );
  const [note, setNote] = useState(group.review?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(20);
  const [onlyNew, setOnlyNew] = useState(false);
  const guidance = errorGuidance.get(group.code);
  const events = onlyNew ? group.reports.filter((r) => r.id > (group.review?.throughId ?? 0)) : group.reports;

  async function save() {
    const review = {
      code: group.code,
      throughId: group.throughId,
      status,
      note: note.trim(),
      revision: group.review?.revision ?? 0,
    };
    setError("");
    setSaving(true);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(review),
      });
      if (!response.ok)
        throw new Error(
          response.status === 409
            ? "This review changed. Close and refresh before saving."
            : "Could not save this review.",
        );
      saved({ ...review, revision: review.revision + 1 });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save this review.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle className="break-all pr-6 font-mono text-base">{group.code}</DialogTitle>
          <DialogDescription>
            {group.accounts} accounts · {group.reports.length} reports · {group.pending} new
          </DialogDescription>
        </DialogHeader>
        {guidance && <p className="border-l-2 border-border pl-3 text-sm leading-relaxed">{guidance}</p>}
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-xs">
            Review status
            <select className={select} value={status} onChange={(e) => setStatus(e.target.value as ReviewStatus)}>
              {Object.entries(reviewLabels).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Button size="sm" className="h-9" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save review"}
          </Button>
        </div>
        <label className="grid gap-1 text-xs">
          Team note
          <textarea
            className="min-h-16 rounded-md border bg-background p-2 text-sm"
            maxLength={1000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Findings, fix or next check"
          />
        </label>
        <p className="text-xs text-muted-foreground">
          Saving marks this code reviewed for all clients through report #{group.throughId}. A new report reopens a
          fixed group.
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <label className="mr-auto flex items-center gap-2 text-sm">
            <input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />
            New only
          </label>
          <CopyButton groups={[group]} onlyNew label="Copy new" />
          <CopyButton groups={[group]} onlyNew={false} label="Copy group" />
        </div>
        {!events.length && (
          <p className="py-4 text-sm text-muted-foreground">No new reports since the last review.</p>
        )}
        <ol className="divide-y">
          {events.slice(0, limit).map((r) => (
            <li key={r.id} className="space-y-2 py-4 text-sm">
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <time dateTime={r.time}>{date(r.time)} UTC+2</time>
                <span>#{r.id}</span>
                <span>Account #{r.account}</span>
                {r.id > (group.review?.throughId ?? 0) && (
                  <span className="font-medium text-blue-700 dark:text-blue-300">New</span>
                )}
              </div>
              <p className="break-words font-medium">{r.action}</p>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{r.message}</p>
              <p className="break-words text-xs text-muted-foreground">
                {[r.client, r.version, r.host, r.os, r.locale].filter(Boolean).join(" · ")} · Code from{" "}
                {r.source.toLowerCase()}
              </p>
              {(r.stack || Object.keys(r.context).length > 0) && (
                <details>
                  <summary className="cursor-pointer text-xs">Technical details</summary>
                  <pre className="mt-2 whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs [overflow-wrap:anywhere]">
                    {JSON.stringify(r.context, null, 2)}
                    {"\n"}
                    {r.stack}
                  </pre>
                </details>
              )}
            </li>
          ))}
        </ol>
        {events.length > limit && (
          <Button variant="outline" onClick={() => setLimit((n) => n + 20)}>
            Show more reports
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function CepErrors() {
  const [from, setFrom] = useState("2026-12-11");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState("accounts");
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<Pick<Batch, "reports" | "reviews"> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [selected, setSelected] = useState<ErrorGroup | null>(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError("");
    void (async () => {
      const reports: Report[] = [];
      const params = new URLSearchParams({ from });
      let reviews: Review[] = [];
      try {
        for (;;) {
          const response = await fetch(endpoint + "?" + params, { signal: controller.signal, cache: "no-store" });
          if (!response.ok) throw new Error("Could not load CEP errors.");
          const batch: Batch = await response.json();
          if (!reports.length) reviews = batch.reviews;
          reports.push(...batch.reports);
          if (!batch.before) break;
          params.set("before", String(batch.before));
        }
        if (!controller.signal.aborted) setData({ reports, reviews });
      } catch {
        if (!controller.signal.aborted) setError("Could not load CEP errors. Refresh to try again.");
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [from, refresh]);

  const groups = useMemo(() => (data ? groupReports(data.reports, data.reviews) : []), [data]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groups
      .filter((g) => {
        if (status === "pending" ? !g.pending : status && status !== g.status) return false;
        return (
          !q ||
          g.code.toLowerCase().includes(q) ||
          g.reports.some((r) =>
            [r.action, r.client, r.message, r.host, r.context.item].join(" ").toLowerCase().includes(q),
          )
        );
      })
      .sort((a, b) => {
        const recent = b.last.localeCompare(a.last);
        if (sort === "last") return recent;
        if (sort === "reports") return b.reports.length - a.reports.length || recent;
        if (sort === "pending") return b.pending - a.pending || recent;
        return b.accounts - a.accounts || b.reports.length - a.reports.length || recent;
      });
  }, [groups, query, sort, status]);
  const total = filtered.reduce((n, g) => n + g.reports.length, 0);
  const accounts = new Set(filtered.flatMap((g) => g.reports.map((r) => r.account))).size;
  const pending = filtered.reduce((n, g) => n + g.pending, 0);
  const offset = page * 25;

  return (
    <section className="min-w-0 space-y-5" aria-labelledby="errors-title">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 id="errors-title" className="text-2xl font-semibold tracking-tight">
            CEP errors
          </h1>
          <p aria-live="polite" className="mt-1 text-sm tabular-nums text-muted-foreground">
            {data
              ? filtered.length + " groups · " + total + " reports · " + accounts + " accounts"
              : busy
                ? "Loading reports…"
                : "Reports unavailable"}
          </p>
        </div>
        <div className="flex gap-2">
          <CopyButton groups={filtered} onlyNew label={"Copy new (" + pending + ")"} />
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            className="shadow-none"
            onClick={() => {
              setPage(0);
              setRefresh((r) => r + 1);
            }}
          >
            <RefreshCw aria-hidden className="size-4" />
            Refresh
          </Button>
        </div>
      </header>
      <div className="flex flex-wrap items-end gap-3 text-xs text-muted-foreground">
        <label className="grid min-w-0 flex-[1_1_210px] gap-1">
          Search
          <span className="relative">
            <Search className="absolute left-3 top-2.5 size-4" aria-hidden />
            <Input
              className="h-9 border-border pl-9 text-sm text-foreground shadow-none"
              value={query}
              placeholder="Code, action or item"
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
          </span>
        </label>
        <label className="grid flex-auto gap-1 sm:flex-none">
          From (UTC+2)
          <Input
            type="date"
            min="2000-01-01"
            max="2099-12-31"
            className="h-9 border-border text-sm text-foreground shadow-none"
            value={from}
            onChange={(e) => {
              if (e.target.value && e.target.validity.valid && e.target.value !== from) {
                setFrom(e.target.value);
                setPage(0);
                setData(null);
              }
            }}
          />
        </label>
        <label className="grid flex-auto gap-1 sm:flex-none">
          Status
          <select
            className={select}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(0);
            }}
          >
            <option value="">All statuses</option>
            <option value="pending">With new reports</option>
            {Object.entries(statusLabels).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="grid flex-auto gap-1 sm:flex-none">
          Sort by
          <select
            className={select}
            value={sort}
            onChange={(e) => {
              setSort(e.target.value);
              setPage(0);
            }}
          >
            <option value="accounts">Most accounts</option>
            <option value="reports">Most reports</option>
            <option value="pending">Most new</option>
            <option value="last">Last seen</option>
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
          {data && " Showing previous results."}
        </p>
      )}
      <div aria-busy={busy}>
        <div className="hidden grid-cols-[minmax(0,1fr)_5rem_5rem_4rem_7.5rem_8rem] gap-2 border-b pb-3 text-right text-xs text-muted-foreground lg:grid">
          <span className="text-left">Error code / latest message</span>
          <span>Accounts</span>
          <span>Reports</span>
          <span>New</span>
          <span>Status</span>
          <span>Last seen (UTC+2)</span>
        </div>
        {busy &&
          !data &&
          Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex h-[73px] items-center justify-between border-b">
              <div className="h-3 w-1/3 rounded bg-muted" />
              <div className="h-3 w-1/5 rounded bg-muted" />
            </div>
          ))}
        {data && !filtered.length && (
          <p className="border-b py-10 text-center text-sm text-muted-foreground">
            No error groups match these filters.
          </p>
        )}
        {filtered.slice(offset, offset + 25).map((g) => (
          <button
            type="button"
            key={g.code}
            onClick={() => setSelected(g)}
            disabled={busy}
            className="grid w-full min-w-0 grid-cols-1 items-center gap-2 border-b border-border/60 py-4 text-left text-sm tabular-nums hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring lg:grid-cols-[minmax(0,1fr)_5rem_5rem_4rem_7.5rem_8rem] lg:text-right"
          >
            <span className="grid min-w-0 gap-1 text-left">
              <span className="break-all font-mono text-[13px] font-medium">{g.code}</span>
              <span className="truncate text-[13px] text-muted-foreground">{g.reports[0].message}</span>
            </span>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs lg:contents lg:text-sm">
              <span className="font-medium">
                {g.accounts}
                <span className="lg:sr-only"> accounts</span>
              </span>
              <span>
                {g.reports.length}
                <span className="lg:sr-only"> reports</span>
              </span>
              <span
                className={g.pending ? "font-medium text-blue-700 dark:text-blue-300" : "text-muted-foreground"}
              >
                {g.pending}
                <span className="lg:sr-only"> new</span>
              </span>
              <Status group={g} />
              <time className="text-xs text-muted-foreground" dateTime={g.last}>
                {date(g.last)}
              </time>
            </span>
          </button>
        ))}
        {filtered.length > 25 && (
          <footer className="mt-4 flex items-center justify-end gap-3 text-sm">
            <Button size="sm" variant="outline" disabled={!page} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            {page + 1} / {Math.ceil(filtered.length / 25)}
            <Button
              size="sm"
              variant="outline"
              disabled={offset + 25 >= filtered.length}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </footer>
        )}
      </div>
      {selected && (
        <GroupDialog
          group={selected}
          close={() => setSelected(null)}
          saved={(review) => {
            setData((d) => d && { ...d, reviews: [...d.reviews.filter((r) => r.code !== review.code), review] });
            setSelected(null);
            setPage(0);
          }}
        />
      )}
    </section>
  );
}
