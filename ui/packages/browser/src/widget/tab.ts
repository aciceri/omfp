/** A tab as `browser.tabs` lists it (the plugin's `Browser.tabs`, the widget's data). */

/** What the live view shows of a tab. */
export interface TabInfo {
  id: string;
  url: string;
  title: string;
  /** The last action on the tab, as the agent asked it. */
  lastAction: string;
  /** The latest screenshot, as a `data:image/png;base64,…` URL. */
  screenshot: string | null;
  current: boolean;
}
