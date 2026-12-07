/** The host's default timer for following open files (AGT-027, UI-110), independent of the file hooks. */

/** How often an open file is checked for changes (UI-110). */
export const FILE_POLL_MS = 2000;

/** Runs `check` periodically until the returned function is called; the host's default is every 2 s. */
export type FilePoll = (check: () => void) => () => void;

export const intervalPoll: FilePoll = (check) => {
  const timer = setInterval(check, FILE_POLL_MS);
  return () => clearInterval(timer);
};
