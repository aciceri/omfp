/** The live voice styles (UI-182, UI-187, UI-1308, UI-1309, UI-1311, UI-1312), injected by the window module: the panel, the spectrum (a canvas whose colors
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
    gap: var(--omfp-s1);
  }

  /* Wrapped; past 5 lines its start is cut, so the latest words stay in view (UI-534). */
  .omfp-live__line {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    max-block-size: 5lh;
    overflow: hidden;
    margin: 0;
    color: var(--omfp-on-surface);
    overflow-wrap: break-word;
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

  .omfp-live__activity[data-activity] {
    display: inline-flex;
    align-items: center;
    gap: var(--omfp-s1);
    padding: var(--omfp-s1) var(--omfp-s2);
    border-radius: var(--omfp-r-card);
    font-weight: var(--omfp-fw-strong);
    color: var(--omfp-on-surface);
    background: color-mix(in oklab, var(--activity-color) 20%, var(--omfp-surface-container-low));
  }

  .omfp-live__activity[data-activity="search"] {
    --activity-color: var(--omfp-tertiary);
  }

  .omfp-live__activity[data-activity="delegation"] {
    --activity-color: var(--omfp-secondary);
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
    gap: var(--omfp-s2);
    margin-inline-start: auto;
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

/* Both sizes stay inside the chat pane. Split exposes the written thread above the call. */
@layer omfp-widgets {
  .omfp-composer-area:has(> .omfp-live[data-size]) {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    block-size: min(100%, 100dvh);
    min-block-size: 0;
    padding-bottom: max(var(--omfp-s3), env(safe-area-inset-bottom, 0px));
    padding-left: max(var(--omfp-gutter), env(safe-area-inset-left, 0px));
    padding-right: max(var(--omfp-gutter), env(safe-area-inset-right, 0px));
    scrollbar-gutter: auto;
  }

  .omfp-composer-area:has(> .omfp-live[data-size="split"]) {
    block-size: min(50%, 50dvh);
  }

  /* Hide the frame, including its rail and jump button, and the sibling search bar.
     Removing them from layout also keeps their controls out of the tab order. */
  .omfp-chat:has(> .omfp-composer-area > .omfp-live[data-size="maximized"])
    > :is(.omfp-transcript-frame, .omfp-transcript__search) {
    display: none;
  }

  .omfp-composer-area > .omfp-live[data-size] {
    flex: 1 1 auto;
    inline-size: 100%;
    max-inline-size: none;
    min-block-size: 0;
    margin-block-end: 0;
  }

  .omfp-composer-area:has(> .omfp-live[data-size]) > .omfp-queue {
    max-block-size: 25%;
    overflow: auto;
  }

  .omfp-live[data-size] > .omfp-live__body {
    flex: 1 1 auto;
    min-block-size: 0;
    overflow: auto;
  }

  .omfp-live[data-size] :is(.omfp-spectrum, .omfp-voice-meter) {
    flex: none;
    block-size: clamp(2rem, 24dvh, 12rem);
  }

  .omfp-live[data-size="split"] :is(.omfp-spectrum, .omfp-voice-meter) {
    block-size: clamp(2rem, 10dvh, 5rem);
  }

  .omfp-live__lines--scroll {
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

  .omfp-live__unread {
    color: color-mix(in oklab, var(--omfp-on-surface) 82%, var(--omfp-surface));
  }

  .omfp-live[data-size] .omfp-live__lines--scroll {
    flex: 1 1 0;
    min-block-size: min(4rem, 12dvh);
  }

  .omfp-live[data-view="elsewhere"] .omfp-live__lines--scroll {
    max-block-size: min(16rem, 35dvh);
  }

  .omfp-live__lines--scroll .omfp-live__line[data-role] {
    color: var(--omfp-on-surface);
    display: block;
    overflow: visible;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    max-block-size: none;
  }

  .omfp-live[data-size] .omfp-live__status {
    flex: none;
    margin-block-start: auto;
  }

  .omfp-live[data-size] .omfp-live__actions {
    flex-wrap: wrap;
  }
}
`;
