/** The composer's native file picker, and what is attached: thumbnails of images and chips of other files, each
 * removable (UI-060, UI-2092). */
import { Chip, Icon, IconButton } from "omfp/kit";
import { type Draft, strings } from "omfp/sdk";
import { useRef } from "react";

const text = strings.chat.composer;

/** Activate the browser's picker within the press. Reset after a choice so the same file can be picked again. */
export function AttachmentPicker({
  disabled = false,
  onFiles,
}: {
  disabled?: boolean;
  onFiles: (files: readonly File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <IconButton
        type="button"
        label={text.attachFiles}
        aria-description={text.attachTypes}
        icon={<Icon name="plus" />}
        data-testid="attach-files"
        isDisabled={disabled}
        onPress={() => inputRef.current?.click()}
      />
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        disabled={disabled}
        onChange={({ currentTarget: input }) => {
          const files = Array.from(input.files ?? []);
          input.value = "";
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}

/** The attached images and files, each removable unless `locked` (the message on its way). */
export function Attachments({
  draft,
  setDraft,
  locked = false,
}: {
  draft: Draft;
  setDraft: (update: (previous: Draft) => Draft) => void;
  locked?: boolean;
}) {
  return (
    <ul className="omfp-composer__attachments" aria-label={text.attachments}>
      {draft.images.map((image, index) => (
        // Attachments have no identity besides their position.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <li key={index} className="omfp-composer__attachment" data-testid="attachment">
          <img src={`data:${image.mimeType ?? ""};base64,${image.data ?? ""}`} alt={text.attachment(index + 1)} />
          <IconButton
            label={text.removeAttachment(index + 1)}
            icon="×"
            data-testid="attachment-remove"
            isDisabled={locked}
            onPress={() =>
              setDraft((previous) => ({
                ...previous,
                images: previous.images.filter((_, position) => position !== index),
              }))
            }
          />
        </li>
      ))}
      {draft.files?.map(({ name, path }) => (
        <li key={path} className="omfp-composer__file" data-testid="attached-file">
          <Chip
            title={name}
            {...(locked
              ? {}
              : {
                  onRemove: () =>
                    setDraft(({ files, ...previous }) => {
                      const rest = files?.filter((file) => file.path !== path) ?? [];
                      return rest.length === 0 ? previous : { ...previous, files: rest };
                    }),
                })}
            removeLabel={text.removeFile(name)}
            removeTestId="attached-file-remove"
          >
            {name}
          </Chip>
        </li>
      ))}
    </ul>
  );
}
