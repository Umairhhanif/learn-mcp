import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";
import { formatAmount, structuredOf, textOf } from "./shared";
import "./widget.css";

type OrderRow = {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  total: number | string;
};
type OrdersPage = { orders: OrderRow[]; nextCursor: string | null };

function OrdersTable() {
  const [page, setPage] = useState<OrdersPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const {
    app,
    isConnected,
    error: connectError,
  } = useApp({
    appInfo: { name: "OrdersTable", version: "1.0.0" },
    capabilities: {},
    // Handlers must exist before connect(), or the first tool result is lost.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        setError(result.isError ? textOf(result) : null);
        const data = structuredOf<OrdersPage>(result);
        if (data) setPage(data);
      };
    },
  });
  // Applies the host's CSS variables and fonts, so the widget matches the
  // chat around it in light and dark mode.
  useHostStyleVariables(app);
  useHostFonts(app);

  async function loadNextPage() {
    if (!app || !page?.nextCursor) return;
    setBusy(true);
    setError(null);
    try {
      // The host runs this call as the signed-in user, so the server checks the
      // caller's company again. The widget never holds a token.
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor: page.nextCursor },
      });
      if (result.isError) {
        setError(textOf(result));
        return;
      }
      const next = structuredOf<OrdersPage>(result);
      if (next) {
        setPage({
          orders: [...page.orders, ...next.orders],
          nextCursor: next.nextCursor,
        });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Orders</h1>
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
      {!page && isConnected && !error && (
        <p className="muted">Waiting for order data…</p>
      )}
      {page && page.orders.length === 0 && (
        <p className="muted">No orders match these filters.</p>
      )}
      {page && page.orders.length > 0 && (
        <table>
          <caption className="muted">
            {page.orders.length} order(s), newest first
          </caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {page.orders.map((order) => (
              <tr key={order.order_id}>
                <td>{order.order_id}</td>
                <td>{order.order_date}</td>
                <td>{order.customer_name}</td>
                <td className="num">{formatAmount(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {page?.nextCursor && (
        <button type="button" onClick={loadNextPage} disabled={busy || !app}>
          {busy ? "Loading…" : "Next page"}
        </button>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
