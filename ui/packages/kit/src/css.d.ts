/**
 * Stylesheets the kit imports (`./katex.css` as text, UI-850); Bun's bundler handles them. The kit's entry references
 * this file, so every program that type-checks `omfp/kit` (the repository's, `workspaces.check`'s) sees it (DMN-1430).
 */
declare module "*.css";
