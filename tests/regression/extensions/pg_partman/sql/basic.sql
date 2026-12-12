-- Use the image's partman installation. Installing it here would hide a missing init script.
CREATE TABLE test_partitioned (
    id SERIAL,
    created_at TIMESTAMPTZ NOT NULL,
    data TEXT,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

SELECT partman.create_parent(
    p_parent_table := 'public.test_partitioned',
    p_control := 'created_at',
    p_interval := '1 day',
    p_premake := 2
);

-- Count actual children, excluding the default partition.
SELECT count(*) >= 2 AS has_partitions
FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
WHERE i.inhparent = 'public.test_partitioned'::regclass
  AND pg_get_expr(c.relpartbound, c.oid) <> 'DEFAULT';

SELECT parent_table, partition_interval, premake
FROM partman.part_config
WHERE parent_table = 'public.test_partitioned';

-- A successful insert alone can land in the catch-all partition.
INSERT INTO test_partitioned (created_at, data)
VALUES (now(), 'test data');

SELECT count(*) = 1 AND bool_and(pg_get_expr(c.relpartbound, c.oid) <> 'DEFAULT') AS routed
FROM test_partitioned t JOIN pg_class c ON c.oid = t.tableoid;
