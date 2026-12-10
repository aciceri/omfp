/** The live voice styles (UI-182, UI-187, UI-1316, UI-1317), injected by the window module: the panel, the spectrum (a canvas whose colors
 * script reads from the role tokens) and its static meter below motion `full`, in the kit's layer, with tokens only. The
 * user's voice leads with `tertiary`, the assistant's with `primary`. */
export const LIVE_CSS = `@layer omfp-kit {
  .omfp-live {
    --bbox-line: var(--omfp-rule);
    --bbox-bg: var(--omfp-surface-container-low);
  }

  .omfp-live__body {
    --bbox-pad-x: var(--omfp-s4);
    padding-block: var(--omfp-s1) var(--omfp-s3);
  }

  .omfp-live[data-status="error"] {
    --bbox-line: color-mix(in oklab, var(--omfp-error) 45%, transparent);
  }

  /* Its keys work only while it has the focus (UI-182): a primary border says so. */
  .omfp-live:focus {
    --bbox-line: color-mix(in oklab, var(--omfp-primary) 55%, transparent);
  }

  .omfp-spectrum {
    position: relative;
    block-size: 3rem;
  }

  .omfp-spectrum__canvas {
    display: block;
    inline-size: 100%;
    block-size: 100%;
  }

  .omfp-spectrum__probe {
    position: absolute;
    inline-size: 0;
    block-size: 0;
    overflow: hidden;
  }

  .omfp-voice-meter {
    display: grid;
    align-content: center;
    block-size: 3rem;
  }

  .omfp-voice-meter__track {
    display: block;
    block-size: 0.5rem;
    overflow: hidden;
    border-radius: 999px;
    background: color-mix(in oklab, var(--omfp-on-surface) 10%, transparent);
  }

  .omfp-voice-meter__fill {
    display: block;
    block-size: 100%;
    border-radius: inherit;
    background: var(--omfp-grad);
    transition: inline-size 120ms linear;
  }

  .omfp-voice-meter[data-voice="user"] .omfp-voice-meter__fill {
    background: linear-gradient(90deg, var(--omfp-grad-end), var(--omfp-tertiary) 38%, var(--omfp-primary));
  }

  .omfp-voice-meter[data-status="muted"] .omfp-voice-meter__fill {
    background: var(--omfp-outline);
  }

  .omfp-live__lines {
    display: grid;
    align-content: start;
    gap: var(--omfp-s3);
    overflow: auto;
    overscroll-behavior: contain;
  }

  .omfp-live__turn {
    min-inline-size: 0;
    max-inline-size: min(86%, 66ch);
    margin-inline-end: auto;
    text-align: start;
  }

  .omfp-live__turn[data-role="user"] {
    margin-inline-start: auto;
    margin-inline-end: 0;
    text-align: end;
  }

  .omfp-live__line {
    margin: 0;
    color: var(--omfp-on-surface);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }

  .omfp-live__line[data-role="user"] {
    color: var(--omfp-on-surface-variant);
  }

  .omfp-live__message {
    margin: 0;
    font-size: var(--omfp-fs-sm);
    color: var(--omfp-error);
  }

  .omfp-live__status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--omfp-s1);
    font-size: var(--omfp-fs-xs);
    color: var(--omfp-on-surface-variant);
  }

  .omfp-live__dot {
    color: var(--omfp-outline);
  }

  .omfp-live[data-status="connecting"] .omfp-live__dot {
    color: var(--omfp-warn);
  }

  .omfp-live[data-status="listening"] .omfp-live__dot {
    color: var(--omfp-primary);
  }

  .omfp-live[data-status="speaking"] .omfp-live__dot {
    color: var(--omfp-tertiary);
  }

  .omfp-live[data-status="working"] .omfp-live__dot {
    color: var(--omfp-secondary);
  }

  .omfp-live[data-status="error"] .omfp-live__dot {
    color: var(--omfp-error);
  }

  .omfp-live__state {
    color: var(--omfp-on-surface);
  }

  .omfp-live__hint {
    display: inline-flex;
    align-items: baseline;
    gap: var(--omfp-s1);
  }

  .omfp-live__sep {
    color: var(--omfp-rule-strong);
  }

  .omfp-live__actions {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--omfp-s2);
    margin-inline-start: auto;
  }

  @media (pointer: coarse) {
    .omfp-live__actions .omfp-button {
      min-inline-size: var(--omfp-touch);
      min-block-size: var(--omfp-touch);
    }
  }

  .omfp-live:focus-visible,
  .omfp-live.is-focus {
    outline: var(--omfp-focus-w) solid var(--omfp-focus-color);
    outline-offset: var(--omfp-focus-off);
  }

  /* Over the queue chips, over the composer. */
  .omfp-composer-area > .omfp-live {
    margin-block-end: var(--omfp-s2);
  }

  /* The boring skin: the user's meter in solid tertiary. */
  :root[data-skin="boring"] .omfp-voice-meter[data-voice="user"] .omfp-voice-meter__fill {
    background: var(--omfp-tertiary);
  }
}

/* Both sizes stay inside the chat pane. The dock has the footprint of a small composer panel,
   not a second half of the chat; flex layout gives the written thread the remaining space. */
@layer omfp-widgets {
  .omfp-composer-area:has(> .omfp-live[data-size]) {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    min-block-size: 0;
    padding-bottom: max(var(--omfp-s3), env(safe-area-inset-bottom, 0px));
    padding-left: max(var(--omfp-gutter), env(safe-area-inset-left, 0px));
    padding-right: max(var(--omfp-gutter), env(safe-area-inset-right, 0px));
    scrollbar-gutter: auto;
  }

  .omfp-composer-area:has(> .omfp-live[data-size="maximized"]) {
    flex: 1 1 0;
  }

  .omfp-composer-area:has(> .omfp-live[data-size="docked"]) {
    block-size: clamp(11rem, 26%, 13rem);
    max-block-size: 100%;
  }

  /* Give the written dialog priority in a short chat pane, e.g. above a phone keyboard. */
  @media (max-height: 560px) {
    .omfp-composer-area:has(> .omfp-live[data-pending-input]) {
      block-size: auto;
      flex: 0 0 auto;
    }

    .omfp-live[data-pending-input] :is(.omfp-live__lines, .omfp-spectrum, .omfp-voice-meter) {
      display: none;
    }
  }

  /* Removing the frame and search bar from layout also keeps their controls out of the tab order. */
  .omfp-chat:has(> .omfp-composer-area > .omfp-live[data-size="maximized"])
    > :is(.omfp-transcript-frame, .omfp-transcript__search) {
    display: none;
  }

  .omfp-composer-area > .omfp-live[data-size] {
    flex: 1 1 auto;
    inline-size: 100%;
    min-block-size: 0;
    margin-block-end: 0;
  }

  .omfp-composer-area > .omfp-live[data-size="maximized"] {
    max-inline-size: none;
  }

  .omfp-composer-area:has(> .omfp-live[data-size]) > .omfp-queue {
    max-block-size: 20%;
    overflow: auto;
  }

  .omfp-live[data-size] > .omfp-live__body {
    flex: 1 1 auto;
    min-block-size: 0;
    overflow: auto;
  }

  .omfp-live[data-size] :is(.omfp-spectrum, .omfp-voice-meter) {
    flex: none;
    block-size: clamp(1.5rem, 5dvh, 3rem);
    /* With no spoken turns yet, keep the meter and controls at the same end of the panel. */
    margin-block-start: auto;
  }

  .omfp-live[data-size="docked"] :is(.omfp-spectrum, .omfp-voice-meter) {
    block-size: 1.5rem;
  }

  .omfp-live[data-size] .omfp-live__lines {
    flex: 1 1 0;
    min-block-size: min(1.5rem, 8dvh);
  }

  .omfp-live[data-view="elsewhere"] .omfp-live__lines {
    max-block-size: min(8rem, 24dvh);
  }

  .omfp-live[data-size] .omfp-live__status {
    flex: none;
  }
}
`;
