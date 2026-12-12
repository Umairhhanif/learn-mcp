-- First normal form: one value per cell and no repeating groups.
CREATE TABLE staging.flat_sales_1nf (
    org_id text NOT NULL,
    order_id text NOT NULL,
    order_date date NOT NULL,
    customer_name text NOT NULL,
    customer_email text NOT NULL,
    customer_city text NOT NULL,
    product_name text NOT NULL,
    product_category text NOT NULL,
    unit_price numeric(12,2) NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    PRIMARY KEY (org_id, order_id, product_name),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(order_id) <> ''),
    CHECK (trim(product_name) <> '')
);

INSERT INTO staging.flat_sales_1nf (
    org_id,order_id,order_date,customer_name,customer_email,customer_city,
    product_name,product_category,unit_price,quantity
)
SELECT
    source.org_id,
    source.order_id,
    source.order_date,
    trim(source.customer_name),
    lower(trim(source.customer_email)),
    trim(source.customer_city),
    trim(product_part.value),
    trim(category_part.value),
    trim(price_part.value)::numeric(12,2),
    source.quantity
FROM staging.flat_sales AS source
CROSS JOIN LATERAL unnest(string_to_array(source.product_name,';'))
    WITH ORDINALITY AS product_part(value,pos)
CROSS JOIN LATERAL unnest(string_to_array(source.product_category,';'))
    WITH ORDINALITY AS category_part(value,pos)
CROSS JOIN LATERAL unnest(string_to_array(source.unit_price,';'))
    WITH ORDINALITY AS price_part(value,pos)
WHERE product_part.pos = category_part.pos
    AND product_part.pos = price_part.pos;
