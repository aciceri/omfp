/** The gallery's chat (UI-173): the transcript and composers. */
import {
  Badge,
  Button,
  ChatHeader,
  ChatTitle,
  Chip,
  Composer,
  ComposerBar,
  ComposerHint,
  Icon,
  IconButton,
  Kbd,
  Markdown,
  Message,
  Meter,
  QueueChip,
  QueueList,
  Select,
  StateBadge,
  StreamCaret,
  Thinking,
} from "@omfp/kit";
import { useState } from "react";
import { MODELS, Section } from "./parts.tsx";

export function Transcript() {
  const [open, setOpen] = useState(true);
  return (
    <Section title="Transcript" note="UI-171 · UI-147 · UI-338" wide>
      {/* The thread header as the app fills it (UI-443, UI-482, UI-483): the title, the bare state, its one action and
          `⋯`; the workspace, model, usage. */}
      <ChatHeader
        bar={
          <>
            <Button size="sm" icon={<Icon name="folder" />}>
              omfp · 2 repos
            </Button>
            <Select
              label="Model"
              hideLabel
              icon={<Icon name="brain" />}
              items={MODELS}
              selectedKey="opus-4.5"
              onSelectionChange={() => undefined}
            />
            <Meter value={48_200} max={200_000} label="Context" />
          </>
        }
      >
        <ChatTitle>Redesign kit tokens</ChatTitle>
        <StateBadge state="running" bare>
          running
        </StateBadge>
        <Button size="sm" icon={<Icon name="square" />}>
          Stop
        </Button>
        <IconButton variant="secondary" label="More" icon={<Icon name="ellipsis" />} />
      </ChatHeader>
      <ChatHeader bar={<Chip icon={<Icon name="link-2" />}>pmo</Chip>}>
        <ChatTitle placeholder>Untitled</ChatTitle>
      </ChatHeader>
      <div className="omfp-gallery__transcript">
        <Message author="user" name="you">
          <p className="omfp-prose">Move the kit's tokens into one namespace and restyle the buttons.</p>
        </Message>
        <Thinking label="Thinking" meta="4s" expanded={false} />
        <Thinking label="Thinking" meta="12s" expanded={open} onExpandedChange={setOpen}>
          The tokens live in two places; the kit's ad-hoc ones go away without aliases. The buttons read their colors
          from the kit's own names, so the rename touches every rule that draws one: the primary gradient, the danger
          tone and the focus ring. A reader of the transcript skims this reasoning, so it stays light and secondary
          beside the reply below, which carries the answer.
        </Thinking>
        {/* A transcript item with the keyboard focus (UI-132): the tint and the bar beside the message. */}
        <div className="omfp-focus-item omfp-gallery__item is-focus">
          <Message author="assistant" name="omp">
            <Markdown text={"Done: the tokens now live in **one namespace**, `--omfp-*`."} />
          </Message>
        </div>
        {/* The turn goes on (UI-470): no second name line. */}
        <Message author="assistant" name="omp" continues>
          <p className="omfp-prose">
            Restyling the buttons now, starting with the primary gradient
            <StreamCaret />
          </p>
        </Message>
        <Message author="assistant" name="omp" error="The model stopped: rate limited (429).">
          <p className="omfp-prose">Checking the contrast of</p>
        </Message>
      </div>
    </Section>
  );
}

export function Composers() {
  return (
    <Section title="Composer" note="UI-172" wide>
      <div className="omfp-gallery__pair">
        <Composer>
          <textarea
            className="omfp-prose omfp-compose__input"
            rows={2}
            aria-label="Normal"
            placeholder="Message omp…"
          />
          <ComposerBar
            hints={
              <ComposerHint>
                <Kbd>i</Kbd> write
              </ComposerHint>
            }
          >
            <Button variant="primary" size="sm" icon={<Icon name="arrow-up" />} kbd="enter">
              Send
            </Button>
          </ComposerBar>
        </Composer>
        <Composer mode="insert">
          <textarea
            className="omfp-prose omfp-compose__input"
            rows={2}
            aria-label="Insert"
            defaultValue="Insert mode: the composer border changes"
          />
          <ComposerBar
            hints={
              <>
                <Chip icon={<Icon name="paperclip" />} onRemove={() => undefined} removeLabel="Remove attachment">
                  shot.png
                </Chip>
                <ComposerHint>
                  <Kbd>ctrl+enter</Kbd> queue
                </ComposerHint>
              </>
            }
          >
            <Button variant="primary" size="sm" icon={<Icon name="arrow-up" />} kbd="enter">
              Send
            </Button>
          </ComposerBar>
        </Composer>
      </div>
      <div className="omfp-gallery__pair">
        <div className="omfp-gallery__stack">
          <QueueList
            aria-label="Queued messages"
            summary={
              <>
                <Badge tone="warning">3 queued · falling behind</Badge>
                <span>5 in / 2 out</span>
              </>
            }
          >
            <QueueChip kind="follow-up" onPromote={() => undefined} onRemove={() => undefined}>
              and a follow-up after that
            </QueueChip>
            <QueueChip kind="steer" onRemove={() => undefined}>
              use the gradient tokens
            </QueueChip>
            <QueueChip kind="follow-up" busy onPromote={() => undefined} onRemove={() => undefined}>
              removing: wait for the daemon
            </QueueChip>
          </QueueList>
          <Composer mode="insert">
            <textarea
              className="omfp-prose omfp-compose__input"
              rows={2}
              aria-label="Busy"
              defaultValue="One more thing"
            />
            {/* Busy (UI-480): the actions in their order, the primary last at the bottom-right. */}
            <ComposerBar
              hints={
                <ComposerHint>
                  <Kbd>ctrl+c</Kbd> interrupt
                </ComposerHint>
              }
            >
              <Button variant="danger" size="sm" icon={<Icon name="square" />}>
                Abort
              </Button>
              <Button size="sm" kbd="ctrl+enter">
                Queue follow-up
              </Button>
              <Button variant="primary" size="sm" icon={<Icon name="arrow-up" />} kbd="enter">
                Steer now
              </Button>
            </ComposerBar>
          </Composer>
        </div>
        <Composer disabled>
          <textarea
            className="omfp-prose omfp-compose__input"
            rows={2}
            aria-label="Disabled"
            disabled
            placeholder="The thread is archived"
          />
          <ComposerBar>
            <Button variant="primary" size="sm" icon={<Icon name="arrow-up" />} isDisabled>
              Send
            </Button>
          </ComposerBar>
        </Composer>
      </div>
    </Section>
  );
}
