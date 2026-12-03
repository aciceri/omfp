/** The live voice styles (UI-182, UI-187), injected by the window module: the panel, the spectrum (a canvas whose colors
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
`;
