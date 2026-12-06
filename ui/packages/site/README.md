# omfp project website

The single-page project site shares `@omfp/kit` with the app. Its build also runs the nested Astro Starlight project in `docs/`, which generates the agent reference from the daemon before rendering the documentation. The build writes the site to `dist/` and the documentation to `dist/docs/`, linked from the navigation at `/docs/`. Pass an absolute output path to `just build-site` or set `OMFP_SITE_OUT` when running `bun run build:site` from `ui/` to publish both to another directory.

The document starts in the dark color scheme even when the operating system is light, so the dark workspace captures remain visually integrated. The navigation control still switches the complete page to the light scheme.

```sh
just build-site
```

## Showcase carousel

Below the intro and install and demo links, the carousel shows eight WebP views of omfp from `public/carousel/`, 1440×900 captures of a release (0.4.7) on a daemon with invented workspaces, conversations and data: a scripted model answers the agent's turns and the widgets read fixtures instead of real services. Every widget shown is one that runs in a real workspace. The last one is the phone layout (393×852 at 3×) in a drawn phone frame; `docs/brand/screenshot-phone.webp` is the same frame for the README. The hero uses the blog view in both schemes (`screenshot-dark.png` and `screenshot-light.png` in `docs/brand/`); the carousel starts with the pull request review. The carousel advances every eight seconds only while visible, pauses on hover or focus, and stops after manual interaction.

## Analytics

The generated page loads Cloudflare Web Analytics for aggregate, cookie-free traffic metrics. The public beacon token is part of `index-html.ts`; Cloudflare reports visits in the `omfp.dev` Web Analytics dashboard.
