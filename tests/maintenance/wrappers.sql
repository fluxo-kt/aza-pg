-- A local FDW exercises planning and tuple conversion without credentials or network access.
CREATE FOREIGN DATA WRAPPER demo HANDLER hello_world_fdw_handler VALIDATOR hello_world_fdw_validator;


CREATE SERVER fixture FOREIGN DATA WRAPPER demo;


CREATE FOREIGN TABLE hello (id BIGINT, col TEXT) SERVER fixture;


SELECT
  count(*) = 1
  AND bool_and(
    id = 0
    AND col = 'Hello world'
  )
FROM
  hello;