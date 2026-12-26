-- The same meridian has two longitude spellings. Geography must match across them.
SELECT
  ST_Intersects ('POINT(180 80)'::geography, 'POINT(-180 80)'::geography);