export const reviewLabels = {
  investigating: "Investigating",
  unconfirmed: "Unconfirmed",
  bug: "Panel bug",
  external: "External",
  expected: "Expected",
  falsePositive: "False positive",
  fixed: "Fixed",
} as const;
export type ReviewStatus = keyof typeof reviewLabels;
export const statusLabels = { new: "Unreviewed", reopened: "Reopened", ...reviewLabels };
export type Review = { code: string; status: ReviewStatus; note: string; throughId: number; revision: number };
export type Report = {
  id: number;
  account: number;
  time: string;
  action: string;
  client: string;
  message: string;
  code: string;
  source: string;
  version: string;
  host: string;
  os: string;
  locale: string;
  context: Record<string, string | number>;
  stack: string;
};
export type Batch = { reports: Report[]; reviews: Review[]; before: number | null };
export type ErrorGroup = {
  code: string;
  reports: Report[];
  accounts: number;
  last: string;
  throughId: number;
  pending: number;
  status: keyof typeof statusLabels;
  review?: Review;
};

export function groupReports(rows: Report[], reviews: Review[]): ErrorGroup[] {
  const saved = new Map(reviews.map((review) => [review.code, review]));
  const buckets = new Map<string, Report[]>();
  for (const row of rows) {
    const bucket = buckets.get(row.code);
    if (bucket) bucket.push(row);
    else buckets.set(row.code, [row]);
  }
  return Array.from(buckets, ([code, reports]) => {
    const review = saved.get(code);
    const pending = reports.filter((row) => row.id > (review?.throughId ?? 0)).length;
    const status = review?.status === "fixed" && pending ? "reopened" : (review?.status ?? "new");
    reports.sort((a, b) => b.time.localeCompare(a.time) || b.id - a.id);
    return {
      code,
      reports,
      accounts: new Set(reports.map((row) => row.account)).size,
      last: reports[0].time,
      throughId: reports.reduce((id, r) => Math.max(id, r.id), 0),
      pending,
      status,
      review,
    };
  });
}

// Keep account correlations within this export without copying database user IDs.
export function copyPayload(groups: ErrorGroup[], onlyNew: boolean) {
  const aliases = new Map<number, string>();
  return JSON.stringify(
    groups.flatMap((group) => {
      const reports = group.reports.filter((r) => !onlyNew || r.id > (group.review?.throughId ?? 0));
      if (!reports.length) return [];
      return [
        {
          code: group.code,
          status: statusLabels[group.status],
          accounts: new Set(reports.map((r) => r.account)).size,
          count: reports.length,
          reports: reports.map(({ account, ...report }) => {
            if (!aliases.has(account)) aliases.set(account, "U" + (aliases.size + 1));
            return { ...report, account: aliases.get(account) };
          }),
        },
      ];
    }),
    null,
    2,
  );
}
