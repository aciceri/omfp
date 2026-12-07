/** Styles owned by the flavor file previews (UI-562..UI-568), installed by their window module. */

export const FILE_VIEWERS_CSS = `
@layer omfp-widgets {
  /* A relative image without a URL to load it from (UI-562): its alt text, framed like a missing image. */
  .omfp-file__image-alt {
    display: inline-block;
    padding: 0 var(--omfp-s1);
    border: var(--omfp-bw) dashed var(--omfp-rule);
    border-radius: var(--omfp-r-card);
    color: var(--omfp-on-surface-variant);
    font-style: italic;
  }

  /* The table viewer (UI-563..565): the table scrolls in its own box under a sticky header; one line per row, as tall
     as the virtualizer's ROW_PX (table.tsx). */
  .omfp-file__viewer[data-viewer="table"] {
    display: flex;
    flex-direction: column;
    padding: 0;
    overflow: hidden;
  }

  .omfp-file__table {
    flex: 1 1 auto;
    min-block-size: 0;
    overflow: auto;
  }

  .omfp-file__table table {
    border-collapse: separate;
    border-spacing: 0;
    font-family: var(--omfp-font-code);
    font-size: var(--omfp-fs-xs);
  }

  .omfp-file__table th {
    position: sticky;
    inset-block-start: 0;
    z-index: 1;
    padding: 0;
    background: var(--omfp-code-bg);
    border-block-end: var(--omfp-bw) solid var(--omfp-rule);
  }

  .omfp-file__sort {
    inline-size: 100%;
    padding: var(--omfp-s1) var(--omfp-s2);
    border: 0;
    background: none;
    color: var(--omfp-on-surface);
    font: inherit;
    font-weight: var(--omfp-fw-strong);
    text-align: start;
    white-space: nowrap;
    cursor: pointer;
  }

  .omfp-file__table th[aria-sort="ascending"] .omfp-file__sort::after {
    content: " ▲";
    color: var(--omfp-primary);
  }

  .omfp-file__table th[aria-sort="descending"] .omfp-file__sort::after {
    content: " ▼";
    color: var(--omfp-primary);
  }

  .omfp-file__table td {
    block-size: 28px;
    box-sizing: border-box;
    max-inline-size: 40ch;
    padding: 0 var(--omfp-s2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: pre;
    border-block-end: var(--omfp-bw) solid var(--omfp-rule);
  }

  .omfp-file__viewer[data-viewer="table"] > .omfp-file__notice {
    padding: var(--omfp-s1) var(--omfp-s2);
  }

  /* The tree viewer (UI-567, UI-568): nested lists, a disclosure mark on containers, the value colored as the code
     highlighting colors it; the copy buttons are faint until the row is hovered or focused (always there: UI-415). */
  .omfp-file__tree,
  .omfp-file__tree ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .omfp-file__tree ul {
    padding-inline-start: var(--omfp-s4);
    border-inline-start: var(--omfp-bw) solid var(--omfp-rule);
  }

  .omfp-file__tree {
    font-family: var(--omfp-font-code);
    font-size: var(--omfp-fs-xs);
  }

  .omfp-file__node {
    display: flex;
    align-items: baseline;
    gap: var(--omfp-s2);
    min-block-size: var(--omfp-row-h);
    padding-inline: var(--omfp-s1);
    border-radius: var(--omfp-r-card);
  }

  .omfp-file__node:is(:hover, :focus-within) {
    background: var(--omfp-sel-bg);
  }

  .omfp-file__key {
    padding: 0;
    border: 0;
    background: none;
    color: var(--omfp-secondary);
    font: inherit;
    white-space: nowrap;
  }

  button.omfp-file__key {
    cursor: pointer;
  }

  button.omfp-file__key::before {
    content: "▸ ";
    color: var(--omfp-outline);
  }

  button.omfp-file__key[aria-expanded="true"]::before {
    content: "▾ ";
  }

  .omfp-file__value {
    min-inline-size: 0;
    overflow-wrap: anywhere;
    color: var(--omfp-warn);
  }

  .omfp-file__value[data-kind="string"] {
    color: var(--omfp-ok);
  }

  .omfp-file__summary {
    color: var(--omfp-on-surface-variant);
    white-space: nowrap;
  }

  .omfp-file__node-actions {
    display: flex;
    gap: var(--omfp-s1);
    margin-inline-start: auto;
    opacity: 0.45;
  }

  .omfp-file__node:is(:hover, :focus-within) .omfp-file__node-actions {
    opacity: 1;
  }

  .omfp-file__node-actions button,
  .omfp-file__more {
    padding: 0 var(--omfp-s1);
    border: var(--omfp-bw) solid var(--omfp-rule);
    border-radius: var(--omfp-r-card);
    background: none;
    color: var(--omfp-on-surface);
    font: inherit;
    cursor: pointer;
  }

  /* The tree viewer's disclosure is the kit's plain chevron. */
  :root[data-skin="boring"] button.omfp-file__key::before {
    content: "";
    display: inline-block;
    box-sizing: border-box;
    inline-size: calc(var(--omfp-ic-sm) * 0.45);
    block-size: calc(var(--omfp-ic-sm) * 0.45);
    margin-inline-end: var(--omfp-s2);
    border: solid currentColor;
    border-width: 0 calc(var(--omfp-bw) * 1.5) calc(var(--omfp-bw) * 1.5) 0;
    vertical-align: middle;
    transform: rotate(-45deg);
  }

  :root[data-skin="boring"] button.omfp-file__key[aria-expanded="true"]::before {
    content: "";
    transform: rotate(45deg);
  }
}
`;
