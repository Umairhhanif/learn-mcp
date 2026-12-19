import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";
import { formatAmount, structuredOf, textOf } from "./shared";
import "./widget.css";

type Line = { productId: string; quantity: string };
type CreatedOrder = {
  orderId: string;
  orderDate: string;
  customerId: string;
  total: number;
};

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function OrderForm() {
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(today());
  const [lines, setLines] = useState<Line[]>([{ productId: "", quantity: "1" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  const {
    app,
    isConnected,
    error: connectError,
  } = useApp({
    appInfo: { name: "OrderForm", version: "1.0.0" },
    capabilities: {},
    // The call that opened this screen already saved an order: show it, and
    // let staff enter the next one in the form below.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        setError(result.isError ? textOf(result) : null);
        const order = structuredOf<CreatedOrder>(result);
        if (order) setCreated(order);
      };
    },
  });
  useHostStyleVariables(app);
  useHostFonts(app);

  function updateLine(index: number, change: Partial<Line>) {
    setLines((current) =>
      current.map((line, i) => (i === index ? { ...line, ...change } : line)),
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app) return;
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      // The host calls the server as the signed-in user: the tool re-checks the
      // company and the role on the server, never in this page.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId: customerId.trim(),
          orderDate,
          items: lines.map((line) => ({
            productId: line.productId.trim(),
            quantity: Number(line.quantity),
          })),
        },
      });
      if (result.isError) {
        setError(textOf(result));
        return;
      }
      const order = structuredOf<CreatedOrder>(result);
      if (order) setCreated(order);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>New order</h1>
      {connectError && (
        <p className="error" role="alert">
          Could not connect: {connectError.message}
        </p>
      )}
      <form onSubmit={submit}>
        <div className="row">
          <label>
            Customer ID
            <input
              value={customerId}
              onChange={(event) => setCustomerId(event.target.value)}
              required
              maxLength={64}
            />
          </label>
          <label>
            Order date
            <input
              type="date"
              value={orderDate}
              onChange={(event) => setOrderDate(event.target.value)}
              required
            />
          </label>
        </div>
        {lines.map((line, index) => (
          <div className="row" key={index}>
            <label>
              Product ID
              <input
                value={line.productId}
                onChange={(event) =>
                  updateLine(index, { productId: event.target.value })
                }
                required
                maxLength={64}
              />
            </label>
            <label>
              Quantity
              <input
                type="number"
                min={1}
                max={10000}
                value={line.quantity}
                onChange={(event) =>
                  updateLine(index, { quantity: event.target.value })
                }
                required
              />
            </label>
            {lines.length > 1 && (
              <button
                type="button"
                onClick={() =>
                  setLines((current) => current.filter((_, i) => i !== index))
                }
              >
                Remove line
              </button>
            )}
          </div>
        ))}
        <div className="row">
          <button
            type="button"
            onClick={() =>
              setLines((current) => [
                ...current,
                { productId: "", quantity: "1" },
              ])
            }
          >
            Add line
          </button>
          <button
            className="primary"
            type="submit"
            disabled={busy || !isConnected || !app}
          >
            {busy ? "Saving…" : "Create order"}
          </button>
        </div>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {created && (
        <p className="success" role="status">
          Saved order {created.orderId} for {created.customerId} on{" "}
          {created.orderDate}, total {formatAmount(created.total)}.
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
