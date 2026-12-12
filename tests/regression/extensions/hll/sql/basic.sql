-- hll Extension Basic Functionality Test
-- Tests cardinality estimation for analytics workloads

CREATE EXTENSION IF NOT EXISTS hll;

CREATE TABLE test_hll (
    id SERIAL PRIMARY KEY,
    users hll
);

INSERT INTO test_hll (users) VALUES
    (hll_empty()),
    (hll_add(hll_empty(), hll_hash_text('user1'))),
    (hll_add(hll_add(hll_empty(), hll_hash_text('user1')), hll_hash_text('user2')));

SELECT id, hll_cardinality(users)::int AS estimated_cardinality
FROM test_hll
ORDER BY id;

SELECT hll_cardinality(hll_union_agg(users))::int AS total_unique
FROM test_hll;

-- Repeated users across days must count once in the weekly union.
CREATE TABLE test_events (
    event_id SERIAL,
    user_id TEXT,
    day DATE
);

INSERT INTO test_events (user_id, day)
SELECT
    'user_' || (i % 100),
    '2024-01-01'::date + (i % 7)
FROM generate_series(1, 500) i;

CREATE TABLE daily_users AS
SELECT
    day,
    hll_add_agg(hll_hash_text(user_id)) AS user_sketch
FROM test_events
GROUP BY day;

SELECT
    day,
    hll_cardinality(user_sketch)::int AS unique_users
FROM daily_users
ORDER BY day;

SELECT hll_cardinality(hll_union_agg(user_sketch))::int AS weekly_unique
FROM daily_users;

SELECT hll_schema_version(hll_empty());

SELECT
    id,
    hll_type(users) AS sketch_type
FROM test_hll
ORDER BY id;
