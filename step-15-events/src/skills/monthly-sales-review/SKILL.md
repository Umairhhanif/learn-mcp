---
name: monthly-sales-review
description: Prepare a monthly sales review for this company. Use when the user asks how a month went, for a month-end summary, or for a sales review. Pulls the numbers with the sales tools, shows the right screens and writes a short summary with recommendations.
---

# Monthly sales review

Use this skill when the user wants a review of a month's sales, not a single
number and not a list of one customer's orders.

## 1. Fix the month and the company

- If the user did not give a month, use the last complete calendar month and say
  which one you used.
- The connection already speaks for one company. Never ask for, accept or invent
  a company ID, and never try to compare another company's numbers.
- Read `get_company_settings` first for the company's currency and the sales
  total that needs approval, so you can label amounts and flag big orders.

## 2. Pick the right tool

- Totals, best sellers, best customers → `get_sales_summary`
- Individual orders → `list_orders`
- One of the reviewed named reports → `answer_business_question`
- A policy question → `search_sales_policy`
- A product from a description → `find_products`

## 3. Pull the numbers with the tools

Call the tools in this order, and keep to the ones the task needs:

1. `get_sales_summary` with `groupBy: "month"` for the month's period. This is
   the revenue total and it shows the sales chart screen.
2. `get_sales_summary` with `groupBy: "product"` for the same period when the
   user wants best sellers (or `groupBy: "customer"` for best customers).
3. `list_orders` with `from` and `to` for the same period when the user wants
   to see the individual orders. It shows the orders table screen. If there are
   many orders, read the first page and use `nextCursor` only when the detail
   matters; do not page through the whole month by default.
4. `answer_business_question` for one of its named reports when the summary
   does not answer the question, for example `average_order_value` or
   `repeat_customers`.

Do not call `create_order` during a review: a review reads, it does not write.

## 4. Read the results carefully

- Report only numbers the tools returned. Never estimate, round into a different
  figure, or add totals yourself: if you need a sum, call a tool that computes
  it.
- An empty result is an answer: say there was no sales data for that month and
  stop, rather than filling the gap.
- Orders at or above the company's `salesThreshold` need approval; call them
  out by order ID.
- If a tool returns an error, say which data is missing and what you tried. Do
  not retry the same call with the same arguments.

## 5. Write the review

Finish with a short narrative, three to six sentences:

1. One line on the month: revenue, number of orders and the change the data
   actually shows.
2. What stood out: best products, best customers, unusual orders.
3. Two or three concrete recommendations, each tied to a number you saw, for
   example "Coffee is 40 percent of revenue; keep more stock before the next
   month".

Keep the whole answer small enough to read in one screen. Put the detail in the
screens and the tables, and the judgement in the narrative.
