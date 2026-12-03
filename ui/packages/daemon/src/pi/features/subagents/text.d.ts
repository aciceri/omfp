// Bun imports Markdown files `with { type: "text" }` as their text (the bundled agent definitions).
declare module "*.md" {
  const text: string;
  export default text;
}
