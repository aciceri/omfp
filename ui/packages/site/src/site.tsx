import { Badge, Button, Card, Icon, IconButton, LogoMark, Wordmark } from "@omfp/kit";
import { type ReactNode, useEffect, useRef, useState } from "react";

const REPOSITORY = "https://github.com/aciceri/omfp";
const RELEASES = `${REPOSITORY}/releases/latest`;
const DEMO = `${REPOSITORY}/blob/master/README.md#demo`;
/** The documentation site, built into the website's `docs/` (`ui/packages/site/docs`). */
const DOCS = "./docs/";
const INSTALL = "./docs/humans/install/";
const FIRST_RUN = "./docs/humans/first-run/";
const HOW_IT_WORKS = "./docs/humans/architecture/";
const FLAVOR = "./docs/humans/flavor/";
const DEMO_INIT = `import type { Context } from "@omfp/daemon/workspace";

export default (ctx: Context) => {
  ctx.widgets.define("review", "./review.tsx");
  ctx.views.define("pr-review", {
    title: "PR review",
    layout: ["row", {},
      ["col", {}, "omfp:header",
        ["tabs", { id: "main" }, "omfp:chat"]],
      "review",
    ],
  });
};`;

type Scheme = "dark" | "light";

interface ActionLinkProps {
  children: ReactNode;
  href: string;
  primary?: boolean;
}

function ActionLink({ children, href, primary = false }: ActionLinkProps) {
  return (
    <a className="omfp-button site-action" data-variant={primary ? "primary" : "secondary"} href={href}>
      {children}
      <Icon name="external-link" />
    </a>
  );
}

function Screenshot({ scheme }: { scheme: Scheme }) {
  return (
    <div
      className="site-window"
      onPointerMove={(event) => {
        const bounds = event.currentTarget.getBoundingClientRect();
        const horizontal = (event.clientX - bounds.left) / bounds.width - 0.5;
        const vertical = (event.clientY - bounds.top) / bounds.height - 0.5;
        event.currentTarget.style.setProperty("--site-tilt-x", `${-vertical * 4}deg`);
        event.currentTarget.style.setProperty("--site-tilt-y", `${horizontal * 6}deg`);
      }}
      onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty("--site-tilt-x");
        event.currentTarget.style.removeProperty("--site-tilt-y");
      }}
    >
      <div className="site-window__bar" aria-hidden="true">
        <LogoMark className="site-window__mark" />
        <span>blog</span>
        <span className="site-window__status">● 5 workspaces</span>
      </div>
      <picture>
        <img
          src={scheme === "dark" ? "./screenshot-dark.png" : "./screenshot-light.png"}
          alt="omfp with a conversation fixing a blog issue, and the open issues and uncommitted diff beside it"
        />
      </picture>
    </div>
  );
}

const SHOWCASE_SLIDES = [
  {
    src: "./carousel/03-pr-review.webp",
    title: "Review a pull request",
    description: "The agent groups the diff by topic and puts CI and review threads next to the chat.",
    alt: "A pull request review widget with grouped changed files and diffs, beside the agent's review summary.",
  },
  {
    src: "./carousel/01-blog.webp",
    title: "Fix an issue",
    description: "The agent fixes an issue and puts the open issues and the uncommitted diff next to the conversation.",
    alt: "A conversation adding an RSS feed to a blog, beside its open GitHub issues and the uncommitted changes.",
  },
  {
    src: "./carousel/02-browser.webp",
    title: "Summarize a page",
    description: "The agent opens Show HN and adds a five-point summary in a tab below the page.",
    alt: "A browser widget showing Show HN with a summary tab, and the agent's list of launches in the chat.",
  },
  {
    src: "./carousel/04-homelab.webp",
    title: "Track a deploy",
    description: "A custom view puts host metrics, alerts and the rollout status next to the conversation.",
    alt: "An observatory of a NixOS fleet and a running deploy, beside the agent's rollout report.",
  },
  {
    src: "./carousel/05-messages.webp",
    title: "Draft a reply",
    description: "A custom messaging widget shows the group chat beside the agent's draft reply.",
    alt: "A messaging widget with a group chat and the chat list, beside the agent's drafted reply.",
  },
  {
    src: "./carousel/06-agents.webp",
    title: "Subagents, plans and questions",
    description: "Two subagents fix two bugs in parallel; the plan stays visible and the agent asks before shipping.",
    alt: "A conversation with a pending question form, beside the plan and the finished subagents.",
  },
  {
    src: "./carousel/07-github-inbox.webp",
    title: "Triage a GitHub inbox",
    description: "A custom inbox lists pull requests, review requests and mentions beside the agent’s report.",
    alt: "A GitHub inbox of nixpkgs pull requests and mentions, beside the agent's nixpkgs-review report.",
  },
  {
    src: "./carousel/08-phone.webp",
    title: "From your phone",
    description: "The same daemon from a phone: ask how the rollout is going and get a card with its progress.",
    alt: "omfp on a phone: a conversation with a card showing a rollout's progress per host and a reboot button.",
  },
] as const;

const SHOWCASE_INTERVAL_MS = 8_000;

function Showcase() {
  const rootRef = useRef<HTMLElement>(null);
  const swipeStart = useRef<number | undefined>(undefined);
  const [index, setIndex] = useState(0);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(false);
  const [interacted, setInteracted] = useState(false);

  useEffect(() => {
    const root = rootRef.current;
    if (root === null || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting === true), {
      threshold: 0.35,
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    if (!visible || paused || interacted || reduced) return;
    const timer = window.setInterval(
      () => setIndex((current) => (current + 1) % SHOWCASE_SLIDES.length),
      SHOWCASE_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [interacted, paused, visible]);

  const select = (next: number) => {
    setInteracted(true);
    setIndex((next + SHOWCASE_SLIDES.length) % SHOWCASE_SLIDES.length);
  };
  const current = SHOWCASE_SLIDES[index] ?? SHOWCASE_SLIDES[0];
  const autoplaying = visible && !paused && !interacted;

  return (
    <section
      ref={rootRef}
      className="site-showcase"
      id="showcase"
      aria-labelledby="showcase-title"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false);
      }}
    >
      <header className="site-showcase__head">
        <h2 id="showcase-title">Example workspaces</h2>
        <p className="site-hero__note">
          Custom workspaces recorded on omfp 0.4 with sample data and scripted replies. The integrations shown are not
          part of the default setup.
        </p>
      </header>

      <fieldset
        className="site-showcase__stage"
        data-slide={index}
        data-testid="showcase-stage"
        data-autoplay={autoplaying}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") select(index - 1);
          if (event.key === "ArrowRight") select(index + 1);
        }}
        onPointerDown={(event) => {
          swipeStart.current = event.clientX;
        }}
        onPointerUp={(event) => {
          const start = swipeStart.current;
          swipeStart.current = undefined;
          if (start === undefined || Math.abs(event.clientX - start) < 50) return;
          select(index + (event.clientX < start ? 1 : -1));
        }}
      >
        <legend className="omfp-visually-hidden">Agent-built workspaces</legend>
        <figure className="site-showcase__current">
          <img key={current.src} src={current.src} alt={current.alt} fetchPriority={index === 0 ? "high" : "auto"} />
        </figure>
        <IconButton
          className="site-showcase__arrow"
          data-direction="previous"
          label="Previous workspace"
          icon={<span aria-hidden="true">←</span>}
          onPress={() => select(index - 1)}
        />
        <IconButton
          className="site-showcase__arrow"
          data-direction="next"
          label="Next workspace"
          icon={<span aria-hidden="true">→</span>}
          onPress={() => select(index + 1)}
        />
      </fieldset>

      <div className="site-showcase__caption" aria-live="polite">
        <div>
          <Badge tone="primary">example workspace</Badge>
          <h3>{current.title}</h3>
          <p>{current.description}</p>
        </div>
        <span className="site-showcase__count">
          {String(index + 1).padStart(2, "0")} / {String(SHOWCASE_SLIDES.length).padStart(2, "0")}
        </span>
      </div>

      <div className="site-showcase__tabs" role="toolbar" aria-label="Choose a workspace">
        {SHOWCASE_SLIDES.map((slide, slideIndex) => (
          <Button
            key={slide.src}
            size="sm"
            variant="quiet"
            aria-label={`Show ${slide.title}`}
            aria-pressed={slideIndex === index}
            onPress={() => select(slideIndex)}
          >
            {String(slideIndex + 1).padStart(2, "0")}
          </Button>
        ))}
        <span key={index} className="site-showcase__progress" data-running={autoplaying} aria-hidden="true" />
      </div>
    </section>
  );
}

const FEATURES = [
  {
    icon: "folder-git-2" as const,
    title: "Schedule the routine work",
    body: "Run a shell command or start a thread on a schedule. The daemon keeps a history of each job, even when no window is open.",
  },
  {
    icon: "panel-right" as const,
    title: "Start with a chat and a canvas",
    body: "The default view has a chat and a side panel. Ask an agent to fill it, or open a ready-made widget for Git changes, a terminal, or todos.",
  },
  {
    icon: "globe" as const,
    title: "Close the window, not the session",
    body: "Threads and jobs keep running when you close the browser or desktop app. Reopen the window to pick up where you left off.",
  },
  {
    icon: "command" as const,
    title: "Change the defaults",
    body: "The default flavor is a plugin. Keep the widgets and keybindings you want, replace parts of the layout, or start with just the core.",
  },
];

export function Site() {
  const [scheme, setScheme] = useState<Scheme>("dark");
  useEffect(() => {
    document.documentElement.dataset.colorScheme = scheme;
  }, [scheme]);
  const switchScheme = () => {
    const next: Scheme = scheme === "dark" ? "light" : "dark";
    document.documentElement.dataset.colorScheme = next;
    setScheme(next);
  };

  return (
    <div className="site-shell">
      <header className="site-nav">
        <a className="site-nav__brand" href="#top" aria-label="omfp home">
          <Wordmark />
        </a>
        <nav aria-label="Main navigation">
          <a href="#why">why omfp</a>
          <a href={DOCS}>docs</a>
          <a href={HOW_IT_WORKS}>how it works</a>
          <a href={REPOSITORY}>source</a>
          <IconButton label="Switch color scheme" icon={<span aria-hidden="true">◐</span>} onPress={switchScheme} />
        </nav>
      </header>

      <main id="top">
        <section className="site-hero" aria-labelledby="hero-title">
          <div className="site-hero__copy">
            <h1 id="hero-title">A workspace your agents can reshape.</h1>
            <p className="site-hero__lead">
              Run Pi coding agents in parallel on your machine. Ask one to build a pull request panel with the diff,
              checks, and a button to send selected findings back to the coding agent. Save it for the next review.
            </p>
            <div className="site-actions">
              <ActionLink href={INSTALL} primary>
                Install omfp
              </ActionLink>
              <ActionLink href={DEMO}>Watch the demo</ActionLink>
            </div>
            <p className="site-hero__note">
              Pi is included. <a href={FIRST_RUN}>Set up your first workspace</a>.
            </p>
          </div>
          <figure className="site-hero__example">
            <Screenshot scheme={scheme} />
            <figcaption className="site-hero__note">
              Custom view: issues and a diff beside the chat. The default view starts with an empty side panel.
            </figcaption>
          </figure>
        </section>

        <Showcase />
        <section className="site-section" id="why" aria-labelledby="why-title">
          <div className="site-section__copy">
            <h2 id="why-title">Pi inside the daemon</h2>
            <p>
              The local daemon embeds Pi through its SDK instead of launching the CLI. Your workspace can give the agent
              a tool and call the same action from a button in a panel.
            </p>
          </div>
          <div className="site-feature-grid">
            {FEATURES.map((feature) => (
              <Card
                className="site-feature"
                key={feature.title}
                title={
                  <span className="site-feature__title">
                    <Icon name={feature.icon} />
                    {feature.title}
                  </span>
                }
              >
                <p>{feature.body}</p>
              </Card>
            ))}
          </div>
        </section>

        <section className="site-section site-interface" id="interface" aria-labelledby="interface-title">
          <figure className="site-interface__demo">
            <figcaption className="site-kicker">.omfp/init.ts</figcaption>
            <pre>
              <code>{DEMO_INIT}</code>
            </pre>
          </figure>
          <div className="site-section__copy">
            <h2 id="interface-title">Keep the panel for next time</h2>
            <p>
              An agent can mount a panel while you work. If you want it to stick around, save the widget and its actions
              in your workspace and load them from <code>.omfp/init.ts</code>. This example adds a review view next to
              the default one, with <code>review.tsx</code> beside the chat.
            </p>
            <ActionLink href={FLAVOR}>Customize the default flavor</ActionLink>
          </div>
        </section>

        <section className="site-cta" aria-labelledby="cta-title">
          <LogoMark aria-hidden="true" />
          <div>
            <h2 id="cta-title">Try omfp</h2>
          </div>
          <ActionLink href={RELEASES} primary>
            Download the latest release
          </ActionLink>
        </section>
      </main>

      <footer>
        <Wordmark className="site-footer__logo" aria-hidden="true" />
        <span>The f stands for fabulous, right?</span>
        <a className="site-footer__link" href={`${REPOSITORY}/blob/master/LICENSE`}>
          GPL-3.0-or-later
        </a>
      </footer>
    </div>
  );
}
