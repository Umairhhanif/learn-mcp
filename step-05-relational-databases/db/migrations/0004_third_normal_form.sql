-- Third normal form: split category, customer, product and order facts; retain
-- order_items.unit_price as a copy on purpose (the sale price must not change
-- when products.unit_price changes). org_id is in every key; every foreign key
-- includes org_id, so no row can point at another company's row.
CREATE TABLE customers (
    org_id text NOT NULL,
    customer_id text NOT NULL,
    customer_name text NOT NULL,
    customer_email text NOT NULL,
    customer_city text NOT NULL,
    PRIMARY KEY (org_id,customer_id),
    UNIQUE (org_id,customer_email),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(customer_id) <> ''),
    CHECK (trim(customer_name) <> ''),
    CHECK (trim(customer_email) <> ''),
    CHECK (trim(customer_city) <> '')
);
CREATE TABLE categories (
    org_id text NOT NULL,
    category_id text NOT NULL,
    category_name text NOT NULL,
    PRIMARY KEY (org_id,category_id),
    UNIQUE (org_id,category_name),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(category_id) <> ''),
    CHECK (trim(category_name) <> '')
);
CREATE TABLE products (
    org_id text NOT NULL,
    product_id text NOT NULL,
    product_name text NOT NULL,
    category_id text NOT NULL,
    unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
    PRIMARY KEY (org_id,product_id),
    UNIQUE (org_id,product_name),
    FOREIGN KEY (org_id,category_id)
        REFERENCES categories(org_id,category_id),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(product_id) <> ''),
    CHECK (trim(product_name) <> '')
);
CREATE TABLE orders (
    org_id text NOT NULL,
    order_id text NOT NULL,
    customer_id text NOT NULL,
    order_date date NOT NULL,
    PRIMARY KEY (org_id,order_id),
    FOREIGN KEY (org_id,customer_id)
        REFERENCES customers(org_id,customer_id),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(order_id) <> '')
);
CREATE TABLE order_items (
    org_id text NOT NULL,
    order_id text NOT NULL,
    product_id text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
    PRIMARY KEY (org_id,order_id,product_id),
    FOREIGN KEY (org_id,order_id) REFERENCES orders(org_id,order_id),
    FOREIGN KEY (org_id,product_id) REFERENCES products(org_id,product_id),
    CHECK (trim(org_id) <> '')
);

INSERT INTO customers
SELECT
    org_id,
    'c' || substr(md5(lower(trim(customer_email))),1,16),
    customer_name,customer_email,customer_city
FROM staging.customers_2nf;

INSERT INTO categories
SELECT DISTINCT
    org_id,
    'k' || substr(md5(lower(trim(product_category))),1,16),
    trim(product_category)
FROM staging.products_2nf;

INSERT INTO products
SELECT
    source.org_id,
    'p' || substr(md5(
        lower(trim(source.product_name)) || ':' ||
        lower(trim(source.product_category))
    ),1,16),
    source.product_name,
    'k' || substr(md5(lower(trim(source.product_category))),1,16),
    source.unit_price
FROM staging.products_2nf AS source;

INSERT INTO orders
SELECT
    org_id,order_id,
    'c' || substr(md5(lower(trim(customer_email))),1,16),
    order_date
FROM staging.orders_2nf;

INSERT INTO order_items
SELECT
    source.org_id,source.order_id,products.product_id,source.quantity,
    source.unit_price
FROM staging.order_items_2nf AS source
JOIN products
    ON products.org_id = source.org_id
    AND products.product_name = source.product_name;
