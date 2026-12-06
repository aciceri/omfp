const DESCRIPTION =
  "Run Pi coding agents in parallel. Ask them to add panels and controls as you work, then save them for next time.";

export function indexHtml({ script, styles }: { script: string; styles: readonly string[] }): string {
  return [
    "<!doctype html>",
    '<html lang="en" data-motion="full" data-color-scheme="dark">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="description" content="${DESCRIPTION}">`,
    '<meta property="og:title" content="omfp — a workspace your agents can reshape">',
    `<meta property="og:description" content="${DESCRIPTION}">`,
    '<meta property="og:image" content="https://omfp.dev/carousel/03-pr-review.webp">',
    '<meta property="og:type" content="website">',
    '<meta property="og:url" content="https://omfp.dev/">',
    '<meta name="twitter:card" content="summary_large_image">',
    "<title>omfp — a workspace your agents can reshape</title>",
    '<link rel="icon" href="./icon.svg" type="image/svg+xml">',
    ...styles.map((href) => `<link rel="stylesheet" href="./${href}">`),
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script type="module" src="./${script}"></script>`,
    '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\'{"token":"858ce277aa6745cbad85e070f37125ae"}\'></script>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
