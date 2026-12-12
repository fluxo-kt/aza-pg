// Fixed fixtures use Bun's text loader so changes reach their readers through the import graph.
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.sql" {
  const text: string;
  export default text;
}
declare module "*.tsv" {
  const text: string;
  export default text;
}
declare module "*/.tool-versions" {
  const text: string;
  export default text;
}
