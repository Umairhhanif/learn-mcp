import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";
import { formatAmount, structuredOf, textOf } from "./shared";
import "./widget.css";

type Row = Record<string, unknown>;
type Summary = {
  groupBy: "month" | "product" | "customer";
  period?: { from?: string; to?: string };
  rows: Row[];
};

// The three summary queries return different column names for the same idea
// (a label and a revenue), so each grouping says where to look first.
const LABEL_KEYS: Record<Summary["groupBy"], string[]> = {
  month: ["month"],
  product: ["product_name"],
  customer: ["customer_name"],
};
const CAP = 12;

function labelOf(row: Row, groupBy: Summary["groupBy"]): string {
  for (const key of LABEL_KEYS[groupBy] ?? []) {
    const value = row[key];
    if (typeof value === "string" && value) return value;
  }
  const first = Object.values(row).find(
    (value) => typeof value === "string" && value.length > 0,
  );
  return first === undefined ? "?" : String(first);
}

function valueOf(row: Row): number {
  for (const key of ["revenue", "total", "amount"]) {
    if (row[key] !== undefined) {
      const number = Number(row[key]);
      if (Number.isFinite(number)) return number;
    }
  }
  return 0;
}

function SalesChart() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const {
    app,
    isConnected,
    error: connectError,
  } = useApp({
    appInfo: { name: "SalesChart", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        setError(result.isError ? textOf(result) : null);
        const data = structuredOf<Summary>(result);
        if (data) setSummary(data);
      };
    },
  });
  useHostStyleVariables(app);
  useHostFonts(app);

  // Months stay in date order; products and customers are ranked, so keep the
  // biggest bars and say how many were left out.
  const rows = summary
    ? (summary.groupBy === "month"
        ? summary.rows
        : [...summary.rows].sort((a, b) => valueOf(b) - valueOf(a))
      ).slice(0, CAP)
    : [];
  const max = Math.max(1, ...rows.map(valueOf));

  return (
    <main>
      <h1>Sales by {summary?.groupBy ?? "period"}</h1>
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
      {!summary && isConnected && !error && (
        <p className="muted">Waiting for sales data…</p>
      )}
      {summary && summary.rows.length === 0 && (
        <p className="muted">No sales data for this grouping.</p>
      )}
      {rows.length > 0 && (
        <ul className="bars">
          {rows.map((row, index) => {
            const value = valueOf(row);
            const label = labelOf(row, summary!.groupBy);
            return (
              <li className="bar-row" key={`${label}-${index}`}>
                <span className="bar-label" title={label}>
                  {label}
                </span>
                {/* The bar is decoration; the value is also written as text. */}
                <span className="bar-track" aria-hidden="true">
                  <span
                    className="bar-fill"
                    style={{ width: `${Math.max(2, (value / max) * 100)}%` }}
                  />
                </span>
                <span className="bar-value">{formatAmount(value)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {summary && summary.rows.length > CAP && (
        <p className="muted">
          Showing {CAP} of {summary.rows.length} groups.
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
