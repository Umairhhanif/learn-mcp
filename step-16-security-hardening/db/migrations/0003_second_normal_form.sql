-- Second normal form: with key (org_id, order_id, product_name), split facts
-- that depend on only part of the key. Sale quantity/unit_price remain on the
-- order-line table because they depend on both order and product.
CREATE TABLE staging.customers_2nf (
    org_id text NOT NULL,
    customer_email text NOT NULL,
    customer_name text NOT NULL,
    customer_city text NOT NULL,
    PRIMARY KEY (org_id,customer_email)
);
CREATE TABLE staging.orders_2nf (
    org_id text NOT NULL,
    order_id text NOT NULL,
    customer_email text NOT NULL,
    order_date date NOT NULL,
    PRIMARY KEY (org_id,order_id),
    FOREIGN KEY (org_id,customer_email)
        REFERENCES staging.customers_2nf(org_id,customer_email)
);
CREATE TABLE staging.products_2nf (
    org_id text NOT NULL,
    product_name text NOT NULL,
    product_category text NOT NULL,
    unit_price numeric(12,2) NOT NULL,
    PRIMARY KEY (org_id,product_name)
);
CREATE TABLE staging.order_items_2nf (
    org_id text NOT NULL,
    order_id text NOT NULL,
    product_name text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
    PRIMARY KEY (org_id,order_id,product_name),
    FOREIGN KEY (org_id,order_id)
        REFERENCES staging.orders_2nf(org_id,order_id),
    FOREIGN KEY (org_id,product_name)
        REFERENCES staging.products_2nf(org_id,product_name)
);

INSERT INTO staging.customers_2nf
SELECT DISTINCT ON (org_id,customer_email)
    org_id,customer_email,customer_name,customer_city
FROM staging.flat_sales_1nf
ORDER BY org_id,customer_email,order_date DESC,customer_name;

INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id,order_id)
    org_id,order_id,customer_email,order_date
FROM staging.flat_sales_1nf
ORDER BY org_id,order_id;

INSERT INTO staging.products_2nf
SELECT
    org_id,product_name,min(product_category),min(unit_price)
FROM staging.flat_sales_1nf
GROUP BY org_id,product_name;

INSERT INTO staging.order_items_2nf
SELECT org_id,order_id,product_name,quantity,unit_price
FROM staging.flat_sales_1nf;
