// Bun embeds this stylesheet with its text loader.
declare module "*.review.css" {
  const source: string
  export default source
}
