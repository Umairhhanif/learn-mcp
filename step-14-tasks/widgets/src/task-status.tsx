import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { formatAmount, structuredOf, textOf } from "./shared";
import "./widget.css";

type ReportState =
  | "queued"
  | "running"
  | "input_required"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

const STATUS_LABEL: Record<ReportState, string> = {
  queued: "Queued",
  running: "Working",
  input_required: "Waiting for your confirmation",
  awaiting_approval: "Waiting for admin approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

const TERMINAL: ReadonlySet<ReportState> = new Set([
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
]);

type MonthlyTotal = { month: string; revenue: number; orders: number };
type ProductTotal = {
  productId: string;
  productName: string;
  units: number;
  revenue: number;
};
type CustomerTotal = {
  customerId: string;
  customerName: string;
  orders: number;
  revenue: number;
};

type Summary = {
  ordersCounted: number;
  totals: { revenue: number; orders: number; units: number };
  topProduct: ProductTotal | null;
  topCustomer: CustomerTotal | null;
};

type FullReport = {
  year: number;
  months: number;
  ordersCounted: number;
  totals: { revenue: number; orders: number; units: number };
  byMonth: MonthlyTotal[];
  topProducts: ProductTotal[];
  topCustomers: CustomerTotal[];
};

// The structured data get_report_status returns. The widget gets it from the
// host when the tool call arrives, then keeps asking get_report_status for
// updates, so it works in any host that renders MCP Apps, with or without the
// Tasks extension. The full saved report is also shown when the host passes
// the finished task result's structuredContent.report.
type Status = {
  runId: string;
  year: number;
  months: number;
  status: ReportState;
  currentStep: string;
  pagesDone: number;
  finished: boolean;
  error: string | null;
  refusedReason: string | null;
  expiredReason: string | null;
  cancelledReason: string | null;
  summary: Summary | null;
};

const POLL_INTERVAL_MS = 3_000;

function isReportState(value: unknown): value is ReportState {
  return typeof value === "string" && value in STATUS_LABEL;
}

function isSummary(value: unknown): value is Summary {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const totals = candidate.totals as Record<string, unknown> | undefined;
  return (
    typeof candidate.ordersCounted === "number" &&
    Boolean(totals) &&
    typeof totals!.revenue === "number" &&
    typeof totals!.orders === "number" &&
    typeof totals!.units === "number"
  );
}

function isFullReport(value: unknown): value is FullReport {
  if (!isSummary(value)) return false;
  const candidate = value as unknown as Record<string, unknown>;
  return Array.isArray(candidate.byMonth);
}

function summaryFromReport(report: FullReport): Summary {
  return {
    ordersCounted: report.ordersCounted,
    totals: report.totals,
    topProduct: report.topProducts[0] ?? null,
    topCustomer: report.topCustomers[0] ?? null,
  };
}

function statusFromStructured(
  raw: Record<string, unknown>,
  fallbackRunId: string,
): Status | null {
  if (!isReportState(raw.status)) return null;
  const report = isFullReport(raw.report) ? raw.report : null;
  const summary = isSummary(raw.summary)
    ? raw.summary
    : report
      ? summaryFromReport(report)
      : null;
  return {
    runId:
      typeof raw.runId === "string" && raw.runId ? raw.runId : fallbackRunId,
    year: typeof raw.year === "number" ? raw.year : 0,
    months: typeof raw.months === "number" ? raw.months : 12,
    status: raw.status,
    currentStep:
      typeof raw.currentStep === "string" ? raw.currentStep : raw.status,
    pagesDone: typeof raw.pagesDone === "number" ? raw.pagesDone : 0,
    finished:
      typeof raw.finished === "boolean"
        ? raw.finished
        : TERMINAL.has(raw.status),
    error: typeof raw.error === "string" ? raw.error : null,
    refusedReason:
      typeof raw.refusedReason === "string" ? raw.refusedReason : null,
    expiredReason:
      typeof raw.expiredReason === "string" ? raw.expiredReason : null,
    cancelledReason:
      typeof raw.cancelledReason === "string" ? raw.cancelledReason : null,
    summary,
  };
}

// The widget can open from three tools: generate_sales_report (a task handle),
// start_sales_report (runId + queued) or get_report_status (a status snapshot).
function extract(result: CallToolResult): {
  runId: string | null;
  snapshot: Status | null;
  report: FullReport | null;
} {
  const raw = result as unknown as Record<string, unknown>;
  const structured = (result.structuredContent ?? null) as Record<
    string,
    unknown
  > | null;
  const runId =
    (structured &&
      typeof structured.runId === "string" &&
      structured.runId) ||
    (typeof raw.taskId === "string" && raw.taskId) ||
    null;
  const snapshot = structured
    ? statusFromStructured(structured, runId ?? "")
    : null;
  const report =
    structured && isFullReport(structured.report) ? structured.report : null;
  return { runId: snapshot?.runId || runId, snapshot, report };
}

function TaskStatus() {
  const [runId, setRunId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [report, setReport] = useState<FullReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Bumped by the Refresh button to restart the polling effect at once.
  const [reload, setReload] = useState(0);

  const {
    app,
    isConnected,
    error: connectError,
  } = useApp({
    appInfo: { name: "TaskStatus", version: "1.0.0" },
    capabilities: {},
    // Handlers must exist before connect(), or the first tool result is lost.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        setError(null);
        setPollError(null);
        if (result.isError) {
          setError(textOf(result));
          return;
        }
        const extracted = extract(result);
        if (extracted.runId) {
          // A new tool result is for this run: drop any earlier run's state
          // (a task handle carries no snapshot yet) and let polling fill it in.
          setRunId(extracted.runId);
          setStatus(extracted.snapshot);
          setReport(extracted.report);
          return;
        }
        if (extracted.snapshot) setStatus(extracted.snapshot);
        if (extracted.report) setReport(extracted.report);
      };
    },
  });
  // Applies the host's CSS variables and fonts, so the widget matches the
  // chat around it in light and dark mode.
  useHostStyleVariables(app);
  useHostFonts(app);

  const finished = status?.finished === true;

  useEffect(() => {
    if (!app || !runId || finished) return;
    const client = app;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      if (cancelled) return;
      setRefreshing(true);
      let stop = false;
      try {
        // The host runs this call as the signed-in user, so the server checks
        // the run belongs to this company and user again. The widget holds no
        // token and never reads a company or user id from its input.
        const result = await client.callServerTool({
          name: "get_report_status",
          arguments: { runId },
        });
        if (cancelled) return;
        if (result.isError) {
          setPollError(textOf(result));
          stop = true;
        } else {
          setPollError(null);
          const data = structuredOf<Record<string, unknown>>(result);
          const snapshot = data
            ? statusFromStructured(data, runId!)
            : null;
          if (snapshot) {
            setStatus(snapshot);
            if (snapshot.finished || TERMINAL.has(snapshot.status)) stop = true;
          }
        }
      } catch (cause) {
        if (!cancelled) {
          setPollError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (!cancelled) setRefreshing(false);
      }
      if (!cancelled && !stop) timer = setTimeout(poll, POLL_INTERVAL_MS);
    }

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [app, runId, finished, reload]);

  const period = (() => {
    const year = status?.year ?? report?.year;
    if (!year) return null;
    const months = status?.months ?? report?.months ?? 12;
    return months === 12
      ? `Calendar year ${year}`
      : `${months} months from ${year}-01`;
  })();

  const summary =
    status?.summary ?? (report ? summaryFromReport(report) : null);
  const published = status?.status === "published";
  const working =
    status !== null &&
    (status.status === "queued" ||
      status.status === "running" ||
      status.status === "awaiting_approval");

  return (
    <main>
      <h1>Sales report</h1>
      {connectError && (
        <p className="error" role="alert">
          Could not connect: {connectError.message}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {pollError && (
        <p className="error" role="alert">
          Could not refresh the report status: {pollError}
        </p>
      )}

      {!status && !runId && isConnected && !error && (
        <p className="muted">Waiting for a report run…</p>
      )}
      {runId && !status && !error && (
        <p className="muted" role="status">
          Checking report {runId}…
        </p>
      )}

      {status && (
        <>
          <p className="status-line" role="status">
            <strong>{STATUS_LABEL[status.status]}</strong>
            {period && <span className="muted"> · {period}</span>}
          </p>
          <p className="muted run-id">Run {status.runId}</p>

          {status.status === "queued" && (
            <p className="muted">
              Queued for processing. Progress will appear here.
            </p>
          )}
          {status.status === "running" && (
            <div className="progress">
              <p className="muted">
                Step {status.currentStep} · {status.pagesDone} page(s) read
              </p>
              <span
                className="bar-track"
                role="progressbar"
                aria-label="Report progress"
              >
                <span className="bar-fill indeterminate" />
              </span>
            </div>
          )}
          {status.status === "input_required" && (
            <p className="muted">
              This report covers {status.months} months, more than a year.
              Answer the confirmation form to continue; the task stays paused
              until you do.
            </p>
          )}
          {status.status === "awaiting_approval" && (
            <p className="muted">
              The report is computed and waiting for an admin to approve it.
            </p>
          )}

          {status.refusedReason && (
            <p className="error" role="alert">
              Refused: {status.refusedReason}
            </p>
          )}
          {status.expiredReason && (
            <p className="error" role="alert">
              Expired: {status.expiredReason}
            </p>
          )}
          {status.cancelledReason && (
            <p className="error" role="alert">
              Cancelled: {status.cancelledReason}
            </p>
          )}
          {status.error && (
            <p className="error" role="alert">
              Error: {status.error}
            </p>
          )}

          {published && summary && (
            <section
              className="success report"
              aria-label="Finished report"
            >
              <h2>Finished report{status.year ? `: ${status.year}` : ""}</h2>
              {period && <p className="muted">{period}</p>}
              <dl className="stats">
                <div>
                  <dt>Orders</dt>
                  <dd>{summary.ordersCounted}</dd>
                </div>
                <div>
                  <dt>Revenue</dt>
                  <dd>{formatAmount(summary.totals.revenue)}</dd>
                </div>
                <div>
                  <dt>Units</dt>
                  <dd>{summary.totals.units}</dd>
                </div>
              </dl>
              {summary.topProduct && (
                <p>
                  Top product: {summary.topProduct.productName} (
                  {summary.topProduct.units} units,{" "}
                  {formatAmount(summary.topProduct.revenue)})
                </p>
              )}
              {summary.topCustomer && (
                <p>
                  Top customer: {summary.topCustomer.customerName} (
                  {summary.topCustomer.orders} orders,{" "}
                  {formatAmount(summary.topCustomer.revenue)})
                </p>
              )}
              {report && report.byMonth.length > 0 && (
                <details>
                  <summary>Monthly totals</summary>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Month</th>
                        <th scope="col" className="num">
                          Orders
                        </th>
                        <th scope="col" className="num">
                          Revenue
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byMonth.map((month) => (
                        <tr key={month.month}>
                          <td>{month.month}</td>
                          <td className="num">{month.orders}</td>
                          <td className="num">
                            {formatAmount(month.revenue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
              {report && report.topProducts.length > 0 && (
                <details>
                  <summary>Top products</summary>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Product</th>
                        <th scope="col" className="num">
                          Units
                        </th>
                        <th scope="col" className="num">
                          Revenue
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.topProducts.map((product) => (
                        <tr key={product.productId}>
                          <td>{product.productName}</td>
                          <td className="num">{product.units}</td>
                          <td className="num">
                            {formatAmount(product.revenue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
              {report && report.topCustomers.length > 0 && (
                <details>
                  <summary>Top customers</summary>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Customer</th>
                        <th scope="col" className="num">
                          Orders
                        </th>
                        <th scope="col" className="num">
                          Revenue
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.topCustomers.map((customer) => (
                        <tr key={customer.customerId}>
                          <td>{customer.customerName}</td>
                          <td className="num">{customer.orders}</td>
                          <td className="num">
                            {formatAmount(customer.revenue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
            </section>
          )}

          {published && !summary && (
            <p className="muted">
              This report is published. Its saved result is returned by
              tasks/get.
            </p>
          )}

          {!finished && !published && (
            <button
              type="button"
              onClick={() => setReload((count) => count + 1)}
              disabled={refreshing || !app}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
