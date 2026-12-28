// The screens this server offers, each a self-contained HTML bundle built from
// widgets/ by `npm run build:widgets`. A tool points at one of these URIs in
// its _meta.ui.resourceUri, and the host fetches it with resources/read.
import ordersTableHtml from "../widgets/generated/orders-table.html?raw";
import salesChartHtml from "../widgets/generated/sales-chart.html?raw";
import orderFormHtml from "../widgets/generated/order-form.html?raw";
import taskStatusHtml from "../widgets/generated/task-status.html?raw";

export const ORDERS_TABLE_URI = "ui://widgets/orders-table.html";
export const SALES_CHART_URI = "ui://widgets/sales-chart.html";
export const ORDER_FORM_URI = "ui://widgets/order-form.html";
export const TASK_STATUS_URI = "ui://widgets/task-status.html";

export const WIDGETS = [
  { name: "Orders table", uri: ORDERS_TABLE_URI, html: ordersTableHtml },
  { name: "Sales chart", uri: SALES_CHART_URI, html: salesChartHtml },
  { name: "Order form", uri: ORDER_FORM_URI, html: orderFormHtml },
  { name: "Task status", uri: TASK_STATUS_URI, html: taskStatusHtml },
] as const;
