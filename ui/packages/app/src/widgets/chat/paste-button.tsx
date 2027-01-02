/** UI-2199. On a touch screen one press pastes into the empty message box: there are no paste keys, and the system's own
 * Paste takes a long press in the box. */
import { Button, Icon } from "omfp/kit";
import { errorMessage, reportError, reportTaken, strings, useHost } from "omfp/sdk";
import { useEffect, useRef, useState } from "react";

const text = strings.chat.composer;

/** The one picture type every clipboard has. */
const PNG = "image/png";

/**
 * Whether the browser lets the page read the clipboard, `false` until it said so. Safari and Firefox do not say: they
 * ask the person at each read.
 */
function useClipboardReadable(): boolean {
  const [readable, setReadable] = useState(false);
  useEffect(() => {
    // A page on plain HTTP has no clipboard.
    if (typeof navigator.clipboard?.readText !== "function") return undefined;
    const gone = new AbortController();
    const ask = async () => navigator.permissions.query({ name: "clipboard-read" as PermissionName });
    ask().then(
      (status) => {
        const follow = () => setReadable(status.state !== "denied");
        follow();
        status.addEventListener("change", follow, { signal: gone.signal });
      },
      () => setReadable(true),
    );
    return () => gone.abort();
  }, []);
  return readable;
}

/** What a message takes from the clipboard: its pictures, or else its text. One read, since each can ask the person;
 * call it in the press itself, as browsers require. */
async function readClipboard(): Promise<{ readonly images: readonly File[]; readonly pasted: string }> {
  const { clipboard } = navigator;
  if (typeof clipboard.read !== "function") return { images: [], pasted: await clipboard.readText() };
  const items = await clipboard.read();
  const contents = (type: string) =>
    Promise.all(items.filter((item) => item.types.includes(type)).map((item) => item.getType(type)));
  const images = (await contents(PNG)).map((blob) => new File([blob], "image.png", { type: PNG }));
  const texts = images.length > 0 ? [] : await contents("text/plain");
  return { images, pasted: (await Promise.all(texts.map((blob) => blob.text()))).join("\n") };
}

interface PasteTargets {
  readonly onText: (pasted: string) => void;
  readonly onImages: (images: readonly File[]) => void;
}

/** Mount it in an empty box that takes input; it shows only where the browser may let the page read the clipboard. */
export function PasteButton({ onText, onImages }: PasteTargets) {
  const host = useHost();
  const readable = useClipboardReadable();
  // The browser's own prompt may stay open for long: what it gives then goes into the box as it is by then, and nowhere
  // once the box has text or another chat is open.
  const box = useRef<PasteTargets | undefined>(undefined);
  useEffect(() => {
    box.current = { onText, onImages };
    return () => {
      box.current = undefined;
    };
  }, [onText, onImages]);
  if (!readable) return null;
  const paste = async () => {
    try {
      const { images, pasted } = await readClipboard();
      if (images.length > 0) box.current?.onImages(images);
      else if (pasted !== "") box.current?.onText(pasted);
      else reportTaken(host, text.pasteNothing);
    } catch (error) {
      // So ends a prompt the person closed, which needs no comment.
      if (error instanceof DOMException && error.name === "NotAllowedError") return;
      reportError(host, text.pasteFailed(errorMessage(error)));
    }
  };
  return (
    <Button
      className="omfp-composer__paste-now"
      variant="quiet"
      size="sm"
      icon={<Icon name="clipboard-paste" />}
      data-testid="paste"
      // The on-screen keyboard stays as it is: up while the box has the focus, else down.
      preventFocusOnPress
      onMouseDown={(event) => event.preventDefault()}
      onPress={() => void paste()}
    >
      {text.pasteNow}
    </Button>
  );
}
