/** The trusted app's desktop guest camera and microphone permission dialog (UI-1708). */

import { Button, Checkbox, Dialog } from "@omfp/kit";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { strings } from "../strings/index.ts";

export interface GuestMediaPrompt {
  id: string;
  origin: string;
  devices: ("camera" | "microphone")[];
}

// Give input already aimed at the guest time to finish before accepting an Allow or a remembered choice.
const MEDIA_PROMPT_GUARD_MS = 500;

interface GuestMediaBridge {
  subscribe(listener: (prompt: GuestMediaPrompt | null) => void): () => void;
  answer(id: string, allowed: boolean, remember: boolean): boolean;
}

/** Only the desktop window's trusted preload supplies this bridge; widgets and ordinary web frames do not. */
export function GuestMediaDialog(): ReactNode {
  const [bridge] = useState(() => (window as Window & { omfpGuestMedia?: GuestMediaBridge }).omfpGuestMedia);
  const [prompt, setPrompt] = useState<GuestMediaPrompt | null>(null);
  const current = useRef<GuestMediaPrompt | null>(null);

  useEffect(() => {
    if (bridge === undefined) return;
    const unsubscribe = bridge.subscribe((next) => {
      current.current = next;
      setPrompt(next);
    });
    return () => {
      unsubscribe();
      const pending = current.current;
      current.current = null;
      if (pending !== null) bridge.answer(pending.id, false, false);
    };
  }, [bridge]);

  if (bridge === undefined || prompt === null) return null;
  return (
    <MediaPrompt
      key={prompt.id}
      prompt={prompt}
      onAnswer={(allowed, remember) => {
        // A cancellation can arrive before React removes the old dialog. A reply can also synchronously advance the
        // bridge to the next request, which must not be hidden along with this one.
        if (current.current?.id !== prompt.id || !bridge.answer(prompt.id, allowed, remember)) return;
        if (current.current?.id === prompt.id) {
          current.current = null;
          setPrompt(null);
        }
      }}
    />
  );
}

function MediaPrompt({
  prompt,
  onAnswer,
}: {
  prompt: GuestMediaPrompt;
  onAnswer: (allowed: boolean, remember: boolean) => void;
}): ReactNode {
  const [remember, setRemember] = useState(false);
  const [canGrant, setCanGrant] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setCanGrant(true), MEDIA_PROMPT_GUARD_MS);
    return () => clearTimeout(timer);
  }, []);
  const messageId = useId();
  const text = strings.shell.guestMedia;
  return (
    <Dialog
      isOpen
      isDismissable
      onOpenChange={(open) => {
        if (!open) onAnswer(false, false);
      }}
      title={text.title}
      aria-describedby={messageId}
      data-testid="guest-media-dialog"
    >
      <div id={messageId} className="omfp-dialog__message">
        <strong className="omfp-guest-media-origin">{prompt.origin}</strong>{" "}
        {text.request(prompt.devices.map((device) => text.device[device]).join(text.and))}
      </div>
      <Checkbox isSelected={remember} onChange={setRemember} data-testid="guest-media-remember">
        {text.remember}
      </Checkbox>
      <div className="omfp-dialog__actions">
        <Button
          variant="quiet"
          autoFocus
          isDisabled={remember && !canGrant}
          onPress={() => onAnswer(false, remember)}
          data-testid="guest-media-block"
        >
          {text.block}
        </Button>
        <Button isDisabled={!canGrant} onPress={() => onAnswer(true, remember)} data-testid="guest-media-allow">
          {text.allow}
        </Button>
      </div>
    </Dialog>
  );
}
