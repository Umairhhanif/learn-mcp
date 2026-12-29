-- All NOT NULL, CHECK, UNIQUE, PRIMARY KEY and FOREIGN KEY constraints are
-- declared on the 3NF tables. Add indexes for common company-scoped reads.
CREATE INDEX orders_org_customer_date_idx
    ON orders (org_id,customer_id,order_date DESC);
CREATE INDEX orders_org_date_idx ON orders (org_id,order_date DESC);
CREATE INDEX order_items_org_product_idx ON order_items (org_id,product_id);
CREATE INDEX order_items_org_order_idx ON order_items (org_id,order_id);
CREATE INDEX products_org_category_idx ON products (org_id,category_id);
CREATE INDEX customers_org_city_idx ON customers (org_id,customer_city);
