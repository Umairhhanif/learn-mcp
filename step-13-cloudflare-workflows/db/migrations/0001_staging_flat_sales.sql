CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
    org_id text NOT NULL,
    order_id text NOT NULL,
    order_date date NOT NULL,
    customer_name text NOT NULL,
    customer_email text NOT NULL,
    customer_city text NOT NULL,
    product_name text NOT NULL,
    product_category text NOT NULL,
    unit_price text NOT NULL, -- raw cell; cleaned in 1NF
    quantity integer NOT NULL
);

-- A year of realistic order lines for the demo company. Customer, order and
-- product facts are repeated. Semicolon-separated cells are repaired in 1NF.
WITH generated AS (
    SELECT
        day,
        (extract(doy FROM day)::integer % 12) + 1 AS customer_no,
        (extract(doy FROM day)::integer % 8) + 1 AS product_no,
        ((extract(doy FROM day)::integer * 3) % 4) + 1 AS quantity
    FROM generate_series(
        DATE '2025-01-01', DATE '2025-12-31', interval '1 day'
    ) AS day
), customer_choices AS (
    SELECT * FROM (VALUES
        ('Amina Khan','amina.khan@example.com','Karachi',1),
        ('Bilal Ahmed','bilal.ahmed@example.com','Lahore',2),
        ('Sara Hussain','sara.hussain@example.com','Islamabad',3),
        ('Usman Ali','usman.ali@example.com','Karachi',4),
        ('Fatima Malik','fatima.malik@example.com','Multan',5),
        ('Hassan Raza','hassan.raza@example.com','Peshawar',6),
        ('Ayesha Noor','ayesha.noor@example.com','Faisalabad',7),
        ('Omar Farooq','omar.farooq@example.com','Quetta',8),
        ('Zainab Iqbal','zainab.iqbal@example.com','Karachi',9),
        ('Hamza Siddiqui','hamza.siddiqui@example.com','Lahore',10),
        ('Maryam Butt','maryam.butt@example.com','Rawalpindi',11),
        ('Ahmed Shah','ahmed.shah@example.com','Karachi',12)
    ) AS v(customer_name,customer_email,customer_city,customer_no)
), product_choices AS (
    SELECT * FROM (VALUES
        ('Coffee','Beverages',3.50,1),
        ('Tea','Beverages',4.25,2),
        ('Cookies','Baking',3.75,3),
        ('Flour','Baking',2.25,4),
        ('Rice','Grocery',3.10,5),
        ('Sugar','Grocery',2.75,6),
        ('Milk','Dairy',4.50,7),
        ('Bread','Baking',3.00,8)
    ) AS v(product_name,product_category,unit_price,product_no)
)
INSERT INTO staging.flat_sales (
    org_id,order_id,order_date,customer_name,customer_email,customer_city,
    product_name,product_category,unit_price,quantity
)
SELECT
    'org_demo',
    'ord_' || to_char(generated.day,'YYYYMMDD'),
    generated.day::date,
    customer_choices.customer_name,
    customer_choices.customer_email,
    customer_choices.customer_city,
    product_choices.product_name,
    product_choices.product_category,
    product_choices.unit_price::text,
    generated.quantity
FROM generated
JOIN customer_choices USING (customer_no)
JOIN product_choices USING (product_no);

UPDATE staging.flat_sales
SET customer_city = 'Lahore'
WHERE order_id IN (
    SELECT order_id FROM staging.flat_sales
    WHERE customer_email = 'amina.khan@example.com'
    ORDER BY order_date LIMIT 3
);

INSERT INTO staging.flat_sales (
    org_id,order_id,order_date,customer_name,customer_email,customer_city,
    product_name,product_category,unit_price,quantity
)
VALUES
    ('org_demo','ord_combined_001',DATE '2025-01-15','Amina Khan',
     'amina.khan@example.com','Karachi','Coffee; Tea','Beverages; Beverages',
     '3.50;4.25',1),
    ('org_demo','ord_combined_002',DATE '2025-02-15','Bilal Ahmed',
     'bilal.ahmed@example.com','Lahore','Flour; Cookies','Baking; Baking',
     '2.25;3.75',1),
    ('org_demo','ord_combined_003',DATE '2025-03-15','Sara Hussain',
     'sara.hussain@example.com','Islamabad','Coffee; Cookies',
     'Beverages; Baking','3.50;3.75',1);
