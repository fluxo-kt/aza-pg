-- A direct but expensive edge must lose to the two-hop route.
SELECT
  array_agg(
    node
    ORDER BY
      seq
  ) = ARRAY[1, 2, 3]::BIGINT[]
FROM
  pgr_dijkstra (
    'SELECT * FROM (VALUES (1,1,2,1.0), (2,2,3,2.0), (3,1,3,9.0)) AS edges(id,source,target,cost)',
    1::BIGINT,
    3::BIGINT
  );