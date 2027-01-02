/**
 * @omfp/kit: thin React Aria Components wrappers styled by token CSS (UI-091, UI-093). Import the styles once:
 * `@omfp/kit/tokens.css` (design tokens, `@layer omfp-tokens`) then `@omfp/kit/kit.css` (`@layer omfp-kit`), and
 * `@omfp/kit/boring.css` after them for the opt-in boring skin on `<html data-skin="boring">` (UI-794).
 * Every component forwards `id`, `className`, `data-*` and `aria-*` to its root element.
 */
/// <reference path="./css.d.ts" />
/** React Aria's unstyled `Autocomplete` (filters a collection from a field; the composer's slash commands use it). */
export { Autocomplete, type AutocompleteProps } from "react-aria-components";
export { Badge, type BadgeProps, Chip, type ChipProps, type Tone } from "./badge.tsx";
export {
  Button,
  type ButtonProps,
  type ButtonSize,
  type ButtonVariant,
  IconButton,
  type IconButtonProps,
} from "./button.tsx";
export { Card, type CardCollapsible, type CardProps, type CardTone } from "./card.tsx";
export {
  ApprovalCommand,
  type ApprovalCommandProps,
  BorderBox,
  type BorderBoxProps,
  type BoxHeadingLevel,
  BoxRule,
  type BoxRuleProps,
  InteractionActions,
  type InteractionActionsProps,
  InteractionCard,
  type InteractionCardProps,
  OptionText,
  type OptionTextProps,
  ResolvedLine,
  type ResolvedLineProps,
  type TodoItem,
  TodoList,
  type TodoListProps,
  ToolCard,
  type ToolCardProps,
  type ToolStatus,
} from "./cards.tsx";
export {
  Checkbox,
  type CheckboxProps,
  Radio,
  RadioGroup,
  type RadioGroupProps,
  type RadioProps,
} from "./choice.tsx";
export { cx } from "./class.ts";
export { type CodeAction, CodeActionScope, CodeBlock, type CodeBlockProps } from "./code-block.tsx";
export {
  type Key,
  ListBox,
  ListBoxItem,
  type ListBoxItemProps,
  type ListBoxProps,
  Menu,
  MenuItem,
  type MenuItemProps,
  type MenuProps,
  MenuSection,
  type MenuSectionProps,
  MenuTrigger,
  Select,
  type SelectItem,
  SelectOption,
  type SelectOptionProps,
  type SelectProps,
  Separator,
  type SeparatorProps,
  SubmenuTrigger,
} from "./collection.tsx";
export {
  ConfirmDialog,
  type ConfirmDialogProps,
  Dialog,
  type DialogProps,
  DialogTrigger,
  Popover,
  type PopoverProps,
} from "./dialog.tsx";
export { Diff, type DiffLine, type DiffLineKind, type DiffProps, parsePatch } from "./diff.tsx";
export {
  CodeDiff,
  type CodeDiffLayout,
  type CodeDiffProps,
  CodeEditor,
  type CodeEditorHandle,
  type CodeEditorProps,
  type VimMode,
} from "./editor.tsx";
export {
  EmptyState,
  type EmptyStateProps,
  ERROR_TOAST_MS,
  MessageLog,
  type MessageLogEntry,
  type MessageLogProps,
  type MessageLogTone,
  TOAST_MS,
  Toast,
  type ToastProps,
  ToastRegion,
  type ToastRegionProps,
  type ToastTone,
} from "./feedback.tsx";
export {
  type DataAttributes,
  type FieldDecoration,
  type FieldTexts,
  SearchField,
  type SearchFieldProps,
  TextArea,
  type TextAreaProps,
  TextField,
  type TextFieldProps,
} from "./field.tsx";
export { Highlighted, languageOfPath, loadLanguage } from "./highlight.tsx";
export { Icon, type IconName, type IconProps } from "./icons.tsx";
export {
  type ImageCompare,
  ImageDialog,
  type ImageDialogProps,
  ImageView,
  type ImageViewLabels,
  type ImageViewProps,
} from "./image.tsx";
export { Kbd, type KbdProps, KeyHint, type KeyHintProps } from "./kbd.tsx";
export {
  Disclosure,
  type DisclosureProps,
  Focusable,
  PopoverDialog,
  type PopoverDialogProps,
  Splitter,
  type SplitterProps,
  Toolbar,
  type ToolbarProps,
  Tooltip,
  type TooltipProps,
  TooltipTrigger,
  useMediaQuery,
  useWidthClass,
} from "./layout.tsx";
export { type LogoGradient, LogoIcon, LogoMark, type LogoProps, Wordmark } from "./logo.tsx";
export {
  Code,
  type CodeProps,
  Markdown,
  type MarkdownImageProps,
  type MarkdownProps,
  type MarkdownThreadLinkProps,
} from "./markdown.tsx";
export {
  Count,
  type CountProps,
  compactNumber,
  DiffStat,
  type DiffStatProps,
  ExitCode,
  type ExitCodeProps,
  type MarkState,
  Meter,
  type MeterProps,
  StateBadge,
  type StateBadgeProps,
  StateMark,
  type StateMarkProps,
  type ThreadState,
  useCountUp,
} from "./marks.tsx";
export { MathFormula, type MathFormulaProps } from "./math.tsx";
export { MermaidDiagram, type MermaidDiagramProps } from "./mermaid.tsx";
export { type MotionLevel, motionLevel, useMotionLevel } from "./motion.ts";
export { type PathCompletion, PathField, type PathFieldProps } from "./path-field.tsx";
export {
  absoluteLinkReference,
  linkReference,
  type OpenPath,
  PathLink,
  type PathLinkProps,
  type PathReference,
  pathReference,
  relativeSource,
  resolvePath,
} from "./paths.tsx";
export { PdfView, type PdfViewLabels, type PdfViewProps } from "./pdf.tsx";
export {
  Sheet,
  type SheetProps,
  SheetRow,
  type SheetRowProps,
  SheetSection,
  type SheetSectionProps,
} from "./sheet.tsx";
export {
  ActionRow,
  type ActionRowProps,
  type AreaAction,
  AreaBar,
  type AreaBarProps,
  type AreaItem,
  Brand,
  type BrandProps,
  CommandItem,
  type CommandItemProps,
  CommandLine,
  type CommandLineProps,
  CommandMenu,
  type CommandMenuProps,
  HelpDialog,
  type HelpDialogProps,
  HelpRow,
  type HelpRowProps,
  HelpSection,
  type HelpSectionProps,
  HintRow,
  type HintRowProps,
  type Mode,
  ModeButton,
  type ModeButtonProps,
  ModeLine,
  type ModeLineProps,
  ModeMessages,
  type ModeMessagesProps,
  ModeNotice,
  type ModeNoticeProps,
  ModePill,
  type ModePillProps,
  ModeSegment,
  type ModeSegmentProps,
  type ModeView,
  ModeViewPick,
  type ModeViewPickProps,
  ModeViews,
  type ModeViewsProps,
  NestedRow,
  type NestedRowProps,
  type NoticeTone,
  RowList,
  type RowListProps,
  type StripItem,
  ThreadRow,
  type ThreadRowProps,
  ThreadStrip,
  type ThreadStripProps,
  ToggleRow,
  type ToggleRowProps,
  WhichKey,
  WhichKeyGroup,
  type WhichKeyGroupProps,
  WhichKeyItem,
  type WhichKeyItemProps,
  type WhichKeyProps,
  WorkspaceSection,
  type WorkspaceSectionProps,
} from "./shell.tsx";
export {
  LiveRegion,
  type LiveRegionProps,
  Log,
  type LogEntry,
  type LogProps,
  Progress,
  type ProgressProps,
} from "./status.tsx";
export {
  Tab,
  TabList,
  type TabListProps,
  TabPanel,
  type TabPanelProps,
  type TabProps,
  Tabs,
  type TabsProps,
} from "./tabs.tsx";
export { TerminalEmulator, type TerminalEmulatorProps } from "./terminal.tsx";
export { cssColorReader } from "./theme-colors.ts";
export { watchTheme } from "./theme-watch.ts";
export { threadLinkId, threadLinkUrl } from "./thread-links.ts";
export {
  ChatHeader,
  type ChatHeaderProps,
  ChatTitle,
  type ChatTitleProps,
  Composer,
  ComposerBar,
  type ComposerBarProps,
  ComposerHint,
  type ComposerHintProps,
  type ComposerProps,
  Message,
  type MessageProps,
  QueueChip,
  type QueueChipProps,
  QueueList,
  type QueueListProps,
  StreamCaret,
  type StreamCaretProps,
  Thinking,
  type ThinkingProps,
} from "./transcript.tsx";
export {
  WEB_FRAME_TEXTS,
  WEB_FRAME_TIMEOUT_MS,
  WebFrame,
  type WebFrameProps,
  type WebFrameTexts,
} from "./web-frame.tsx";
export {
  actOnWebView,
  hasNativeWebViews,
  WEB_FRAME_SANDBOX,
  WEB_VIEW_MENU_EVENT,
  WEB_VIEW_TEXTS,
  type WebFrameRefusal,
  type WebFrameUrl,
  WebView,
  type WebViewFindOptions,
  type WebViewFound,
  type WebViewHandle,
  type WebViewLocation,
  type WebViewMenu,
  type WebViewMenuAction,
  type WebViewProps,
  type WebViewShortcut,
  type WebViewTexts,
  type WebViewWindowRequest,
  webFrameUrl,
  webViewMenuOf,
} from "./web-view.tsx";
