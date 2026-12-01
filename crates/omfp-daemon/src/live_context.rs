//! The instructions of a live voice session (DMN-105): omp gives its realtime model only the live prompt, so the daemon
//! sends its own prompt, which makes the voice a relay that forwards to the agent (DMN-115), and the thread's
//! conversation. The Codex realtime endpoint omp signals ignores a call's `instructions` (checked on real calls with
//! omp 19.2.0) and refuses to change them later, so the daemon also hands them, rendered, to the window, which appends
//! them to the session as silent context over the peer's data channel (DMN-118).

use omfp_core::ThreadState;
use omp_rpc::{AgentMessage, AssistantContent, AssistantMessage, MessageContent, UserContent};

use crate::voice_log::Spoken;

/// omfp's live prompt (DMN-115), in place of omp's bundled `packages/coding-agent/src/live/prompts/live-instructions.md`,
/// which makes the voice and the agent one assistant and lets the voice answer "ordinary conversation" itself. It keeps
/// that prompt's terms for omp's delegation protocol (client delegation, commentary context, `"Agent Final Message":`,
/// checked on every omp upgrade, ENV-020) and its template variables (`{{firstName}}`, `{{username}}`).
const PROMPT: &str = include_str!("live_instructions.txt");

/// About how many characters of conversation the section keeps.
pub const CONVERSATION_CAP: usize = 16_000;

/// How many characters one turn keeps, its label included: a longer turn keeps its start and its end around `…`.
pub(crate) const TURN_CAP: usize = 2_000;

/// How many characters of a compaction summary the section keeps, from its start.
const SUMMARY_CAP: usize = 4_000;

/// How many distinct tool uses an assistant turn names.
const TOOL_NOTES: usize = 8;

/// omp's `customType` of the requests the voice delegated (`LIVE_DELEGATION_MESSAGE_TYPE`, 19.4.0).
const LIVE_DELEGATION: &str = "live-delegation";

/// Between two turns.
const TURN_SEPARATOR: &str = "\n\n";

/// How the model reads the section.
const INSTRUCTION: &str = "The conversation of this thread so far, oldest first (earlier turns may be left out, long \
                           turns are shortened around …). `User (spoken):` turns are requests you forwarded to the \
                           agent; `Voice conversation:` turns are what you and the user said in an earlier live \
                           session; `[used: …]` names the tools the agent ran. It is background so you follow what \
                           the user refers to; questions and requests about it still go to the agent.\n\n";

/// How text renders literally in omp's live prompt: omp renders it with its own template engine (a Jinja2 subset,
/// `packages/utils/src/template.ts`, 19.4.0), where `{{`, `{%` and `{#` open a tag and only `{% raw %}` escapes, which
/// a text could end itself. Each opener becomes an output tag printing it as a string literal.
const ESCAPES: [(&str, &str); 3] = [
    ("{{", r#"{{ "{{" }}"#),
    ("{%", r#"{{ "{%" }}"#),
    ("{#", r#"{{ "{#" }}"#),
];

/// Where the voice runs (DMN-117): the thread's workspace and its agent's model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct About {
    pub workspace: String,
    pub folder: std::path::PathBuf,
    /// The workspace's repositories, by name.
    pub repositories: Vec<String>,
    /// The thread's chosen `provider/id`, if any.
    pub model: Option<String>,
}

/// The `instructions` of `live_connect`: omfp's prompt (DMN-115) and what the voice is and where it runs (DMN-117), as
/// [`live_identity`], then the thread context when the thread has a conversation; `spoken` are the conversations of
/// ended sessions not in the thread yet (DMN-113).
#[must_use]
pub fn live_instructions(
    title: &str,
    about: &About,
    state: &ThreadState,
    spoken: &[Spoken],
) -> String {
    let prompt = live_identity(about, state);
    match thread_context(title, state, spoken, CONVERSATION_CAP) {
        Some(context) => format!("{prompt}{context}"),
        None => prompt,
    }
}

/// omfp's prompt (DMN-115) and the `<about>` section (DMN-117): what the window appends to its session (DMN-118). The
/// thread's conversation stays out of it: appended, its `User:` turns read as new requests, and the voice answered
/// and forwarded them before the user said a word (checked on real calls).
#[must_use]
pub fn live_identity(about: &About, state: &ThreadState) -> String {
    format!("{}\n{}", PROMPT.trim_end(), about_section(about, state))
}

/// The OS account omp renders the prompt's `{{username}}` and `{{firstName}}` with (`currentUser` of omp's live
/// controller): the account name, and its first part split at `.`, `_`, `-` or whitespace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveUser {
    pub username: String,
    pub first_name: String,
}

impl LiveUser {
    /// The daemon's account: `$USER`, else `$LOGNAME`, else `user`, as omp falls back.
    #[must_use]
    pub fn from_env() -> Self {
        let username = ["USER", "LOGNAME"]
            .into_iter()
            .find_map(|key| {
                std::env::var(key)
                    .ok()
                    .filter(|value| !value.trim().is_empty())
            })
            .unwrap_or_else(|| "user".to_owned());
        Self::new(username.trim())
    }

    #[must_use]
    pub fn new(username: &str) -> Self {
        let first_name = username
            .split(|c: char| matches!(c, '.' | '_' | '-') || c.is_whitespace())
            .find(|part| !part.is_empty())
            .unwrap_or("there")
            .to_owned();
        Self {
            username: username.to_owned(),
            first_name,
        }
    }
}

/// How many UTF-8 bytes one context append carries at most: the realtime endpoint refuses an append over 500 tokens,
/// and a token is at least one byte, so 500 bytes always fit (omp's own appends use the same bound). The voice may
/// answer each append aloud; the window keeps it silent until the user speaks (UI-181).
const CONTEXT_CHUNK_BYTES: usize = 500;

/// The first context append: without it the voice acknowledges the instructions aloud as they arrive.
const SETUP_START: &str = "Silent setup of this voice session: your instructions and context follow. Never answer or \
                           acknowledge them; stay silent until the user speaks.\n";

/// The last context append.
const SETUP_END: &str = "End of the silent setup. Stay silent until the user speaks, then answer in the user's language.\n";

/// What the window appends to its session (DMN-118): `identity` ([`live_identity`]) with omp's two variables filled
/// in for `user` and every escaped tag opener restored, in appends of at most 500 UTF-8 bytes, cut at line ends where
/// a line fits and at character boundaries where it does not, between a first and a last append telling the voice to
/// stay silent (checked on real calls: without them it acknowledges the instructions aloud).
#[must_use]
pub fn window_context(identity: &str, user: &LiveUser) -> Vec<String> {
    let text = unescape(
        &identity
            .replace("{{firstName}}", &user.first_name)
            .replace("{{username}}", &user.username),
    );
    if text.is_empty() {
        return Vec::new();
    }
    let mut chunks = vec![SETUP_START.to_owned()];
    let mut chunk = String::new();
    for line in text.split_inclusive('\n') {
        if chunk.len() + line.len() > CONTEXT_CHUNK_BYTES && !chunk.is_empty() {
            chunks.push(std::mem::take(&mut chunk));
        }
        for character in line.chars() {
            if chunk.len() + character.len_utf8() > CONTEXT_CHUNK_BYTES {
                chunks.push(std::mem::take(&mut chunk));
            }
            chunk.push(character);
        }
    }
    if !chunk.is_empty() {
        chunks.push(chunk);
    }
    chunks.push(SETUP_END.to_owned());
    chunks
}

/// The `<about>` section (DMN-117): omfp, the voice and the agent, the workspace with its repositories, and the agent's
/// model (the thread's choice, else the one of its last answer). Every tag opener is escaped for omp's renderer.
fn about_section(about: &About, state: &ThreadState) -> String {
    let model = about.model.clone().or_else(|| {
        state
            .transcript
            .iter()
            .rev()
            .find_map(|entry| match &entry.message {
                AgentMessage::Assistant(assistant) => match (&assistant.provider, &assistant.model)
                {
                    (Some(provider), Some(model)) => Some(format!("{provider}/{model}")),
                    (None, Some(model)) => Some(model.clone()),
                    _ => None,
                },
                _ => None,
            })
    });
    let repositories = if about.repositories.is_empty() {
        "none".to_owned()
    } else {
        about.repositories.join(", ")
    };
    let model = model.map_or_default(|model| format!("Agent model: {model}\n"));
    let section = format!(
        "\n<about>\n\
         You are omfp's voice. omfp is the user's app (desktop, web and phone) for the omp coding agent, and omfp's \
         daemon, omp and the agent all run on the user's own computer; only your speech model is OpenAI's, reached \
         through omp's live mode. You have no files, tools or memory beyond this conversation and what the agent \
         reports. The agent is omp on that computer, working in this thread's workspace with its own model: it reads \
         and changes files, runs commands and tools, and reaches the user's notes and data from there.\n\
         Workspace: {} (folder {})\n\
         Repositories: {repositories}\n\
         {model}</about>\n",
        about.workspace,
        about.folder.display(),
    );
    escape(&section)
}

/// The thread context section: the title if any, how to use the conversation, the summary of a compaction, and the
/// most recent turns within `cap` characters, oldest first, `spoken` last. `None` without a conversation. Every tag
/// opener is escaped for omp's renderer.
#[must_use]
pub fn thread_context(
    title: &str,
    state: &ThreadState,
    spoken: &[Spoken],
    cap: usize,
) -> Option<String> {
    let messages: Vec<&AgentMessage> = state
        .transcript
        .iter()
        .map(|entry| &entry.message)
        .collect();
    // omp's history after a restart starts with the summary of what its last compaction removed.
    let (summary, messages) = match messages
        .iter()
        .rposition(|message| matches!(message, AgentMessage::CompactionSummary(_)))
    {
        Some(at) => (compaction_summary(messages[at]), &messages[at + 1..]),
        None => (None, &messages[..]),
    };
    let mut parts = Vec::new();
    if let Some(summary) = summary {
        parts.push(format!("Summary of the earlier conversation:\n{summary}"));
    }
    let mut turns = turns(messages.iter().copied());
    turns.extend(
        spoken
            .iter()
            .map(|spoken| clip(Speaker::Voice.label(), &spoken.lines(), TURN_CAP)),
    );
    parts.extend(recent(&turns, cap));
    if parts.is_empty() {
        return None;
    }
    let mut section = String::from("\n<thread-context>\n");
    let title = title.trim();
    if !title.is_empty() {
        section.push_str("Thread title: ");
        section.push_str(title);
        section.push_str("\n\n");
    }
    section.push_str(INSTRUCTION);
    section.push_str(&parts.join(TURN_SEPARATOR));
    section.push_str("\n</thread-context>\n");
    Some(escape(&section))
}

/// The start of a compaction summary, within [`SUMMARY_CAP`].
fn compaction_summary(message: &AgentMessage) -> Option<String> {
    let AgentMessage::CompactionSummary(compaction) = message else {
        return None;
    };
    let summary = compaction.summary.as_deref()?.trim();
    if summary.is_empty() {
        return None;
    }
    if summary.chars().count() <= SUMMARY_CAP {
        return Some(summary.to_owned());
    }
    let mut kept: String = summary.chars().take(SUMMARY_CAP - 1).collect();
    kept.push('…');
    Some(kept)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Role {
    User,
    Assistant,
}

impl Role {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::User => "User: ",
            Self::Assistant => "Assistant: ",
        }
    }
}

/// Who said a turn of the section.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Speaker {
    User,
    /// A request the voice delegated.
    Spoken,
    /// What was said in an earlier live session (DMN-113).
    Voice,
    Assistant,
}

impl Speaker {
    fn label(self) -> &'static str {
        match self {
            Self::User => "User: ",
            Self::Spoken => "User (spoken): ",
            Self::Voice => "Voice conversation:\n",
            Self::Assistant => "Assistant: ",
        }
    }
}

/// Consecutive messages of one speaker.
struct Turn {
    speaker: Speaker,
    text: String,
    /// Distinct tool uses, in order.
    tools: Vec<String>,
}

impl Turn {
    fn render(&self) -> String {
        let mut body = String::new();
        if !self.tools.is_empty() {
            body.push_str("[used: ");
            let named: Vec<&str> = self
                .tools
                .iter()
                .take(TOOL_NOTES)
                .map(String::as_str)
                .collect();
            body.push_str(&named.join(", "));
            let more = self.tools.len().saturating_sub(TOOL_NOTES);
            if more > 0 {
                body.push_str(" and ");
                body.push_str(&more.to_string());
                body.push_str(" more");
            }
            body.push(']');
            if !self.text.is_empty() {
                body.push('\n');
            }
        }
        body.push_str(&self.text);
        clip(self.speaker.label(), &body, TURN_CAP)
    }
}

/// The conversation as `Speaker: text` turns, consecutive messages of one speaker merged.
fn turns<'a>(messages: impl IntoIterator<Item = &'a AgentMessage>) -> Vec<String> {
    let mut turns: Vec<Turn> = Vec::new();
    for message in messages {
        let Some((speaker, text, tools)) = contribution(message) else {
            continue;
        };
        if !matches!(turns.last(), Some(last) if last.speaker == speaker) {
            turns.push(Turn {
                speaker,
                text: String::new(),
                tools: Vec::new(),
            });
        }
        let Some(turn) = turns.last_mut() else {
            continue;
        };
        if !text.is_empty() {
            if !turn.text.is_empty() {
                turn.text.push_str(TURN_SEPARATOR);
            }
            turn.text.push_str(&text);
        }
        for tool in tools {
            if !turn.tools.contains(&tool) {
                turn.tools.push(tool);
            }
        }
    }
    turns.iter().map(Turn::render).collect()
}

/// What a message adds to the section: user prompts, the requests the voice delegated, assistant text and the tools
/// the assistant ran (name and path), never their output.
fn contribution(message: &AgentMessage) -> Option<(Speaker, String, Vec<String>)> {
    match message {
        AgentMessage::Custom(custom) if custom.custom_type.as_deref() == Some(LIVE_DELEGATION) => {
            let text = joined(custom.content.as_ref().map_or_default(content_parts));
            (!text.is_empty()).then_some((Speaker::Spoken, text, Vec::new()))
        }
        AgentMessage::Custom(custom)
            if custom.custom_type.as_deref() == Some(crate::voice_log::CUSTOM_TYPE) =>
        {
            let text = voice_turns(custom.details.as_ref());
            (!text.is_empty()).then_some((Speaker::Voice, text, Vec::new()))
        }
        AgentMessage::Assistant(assistant) => {
            let text = message_text(message).map_or_default(|(_, text)| text);
            let tools = tool_uses(assistant);
            (!text.is_empty() || !tools.is_empty()).then_some((Speaker::Assistant, text, tools))
        }
        _ => message_text(message).map(|(_, text)| (Speaker::User, text, Vec::new())),
    }
}

/// `name path` for each tool call, `name` alone without a `path` argument.
fn tool_uses(message: &AssistantMessage) -> Vec<String> {
    message
        .content
        .iter()
        .flatten()
        .filter_map(|part| match part {
            AssistantContent::ToolCall(call) => {
                let name = call.name.as_deref()?;
                let path = call
                    .arguments
                    .as_ref()
                    .and_then(|arguments| arguments.get("path"))
                    .and_then(serde_json::Value::as_str);
                Some(path.map_or_else(|| name.to_owned(), |path| format!("{name} {path}")))
            }
            _ => None,
        })
        .collect()
}

/// The turns of a voice conversation's `details` (`{ turns: [{ role, text }] }`, DMN-113), one `User:` or
/// `Assistant:` line each.
fn voice_turns(details: Option<&serde_json::Value>) -> String {
    details
        .and_then(|details| details.get("turns"))
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|turn| {
            let role = turn.get("role")?.as_str()?;
            let text = turn.get("text")?.as_str()?.trim();
            (!text.is_empty()).then(|| format!("{}{text}", crate::voice_log::label(role)))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The text parts of a user or custom message's content, images as `[image]`.
fn content_parts(content: &MessageContent) -> Vec<&str> {
    match content {
        MessageContent::String(text) => vec![text.as_str()],
        MessageContent::UserContentList(list) => list
            .iter()
            .map(|part| match part {
                UserContent::Text(text) => text.text.as_deref().unwrap_or_default(),
                UserContent::Image(_) => "[image]",
            })
            .collect(),
    }
}

/// The non-blank parts, trimmed, one per line.
fn joined(parts: Vec<&str>) -> String {
    parts
        .into_iter()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The text a message contributes: user prompts (not omp's synthetic ones) and assistant text, images as `[image]`.
pub(crate) fn message_text(message: &AgentMessage) -> Option<(Role, String)> {
    let parts: Vec<&str> = match message {
        AgentMessage::User(user) if user.synthetic != Some(true) => {
            user.content.as_ref().map_or_default(content_parts)
        }
        AgentMessage::Assistant(assistant) => assistant
            .content
            .iter()
            .flatten()
            .filter_map(|part| match part {
                AssistantContent::Text(text) => text.text.as_deref(),
                AssistantContent::Image(_) => Some("[image]"),
                _ => None,
            })
            .collect(),
        _ => return None,
    };
    let role = match message {
        AgentMessage::User(_) => Role::User,
        _ => Role::Assistant,
    };
    let text = joined(parts);
    (!text.is_empty()).then_some((role, text))
}

/// The most recent turns within `cap` characters (separators included), oldest first, cut at turn boundaries.
pub(crate) fn recent(turns: &[String], cap: usize) -> Vec<String> {
    let mut kept = Vec::new();
    let mut used = 0;
    for turn in turns.iter().rev() {
        let size = turn.chars().count()
            + if kept.is_empty() {
                0
            } else {
                TURN_SEPARATOR.len()
            };
        if used + size > cap {
            break;
        }
        used += size;
        kept.push(turn.clone());
    }
    kept.reverse();
    kept
}

/// `label` and `body` within `cap` characters: a longer body keeps its start and its end around `…`.
pub(crate) fn clip(label: &str, body: &str, cap: usize) -> String {
    let length = body.chars().count();
    let room = cap.saturating_sub(label.chars().count());
    if length <= room {
        return format!("{label}{body}");
    }
    let room = room.saturating_sub(1);
    let head = room / 2;
    let start: String = body.chars().take(head).collect();
    let end: String = body.chars().skip(length - (room - head)).collect();
    format!("{label}{start}…{end}")
}

/// Makes every tag opener of omp's template engine (`{{`, `{%`, `{#`) render literally ([`ESCAPES`]).
fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('{') {
        escaped.push_str(&rest[..at]);
        let tail = &rest[at..];
        let found = ESCAPES.iter().find(|(opener, _)| tail.starts_with(opener));
        if let Some((opener, literal)) = found {
            escaped.push_str(literal);
            rest = &tail[opener.len()..];
        } else {
            escaped.push('{');
            rest = &tail[1..];
        }
    }
    escaped.push_str(rest);
    escaped
}

/// Undoes [`escape`] in one pass, so a restored opener never joins the escape after it.
fn unescape(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("{{") {
        plain.push_str(&rest[..at]);
        let tail = &rest[at..];
        let found = ESCAPES
            .iter()
            .find(|(_, literal)| tail.starts_with(literal));
        if let Some((opener, literal)) = found {
            plain.push_str(opener);
            rest = &tail[literal.len()..];
        } else {
            plain.push_str("{{");
            rest = &tail[2..];
        }
    }
    plain.push_str(rest);
    plain
}

#[cfg(test)]
mod tests {
    use omfp_core::TranscriptEntry;
    use serde_json::{Value, json};

    use super::*;

    fn state(messages: &[Value]) -> ThreadState {
        ThreadState {
            transcript: messages
                .iter()
                .map(|message| TranscriptEntry {
                    message_id: None,
                    message: AgentMessage::from_value(message.clone()).unwrap(),
                })
                .collect(),
            ..ThreadState::default()
        }
    }

    fn user(text: &str) -> Value {
        json!({ "role": "user", "content": text })
    }

    fn assistant(text: &str) -> Value {
        json!({ "role": "assistant", "content": [{ "type": "text", "text": text }] })
    }

    /// The turns of a section, without its title and instruction lines.
    fn conversation(section: &str) -> Vec<String> {
        let body = section
            .split_once(INSTRUCTION)
            .unwrap()
            .1
            .strip_suffix("\n</thread-context>\n")
            .unwrap();
        body.split(TURN_SEPARATOR).map(str::to_owned).collect()
    }

    // spec: DMN-105
    #[test]
    fn the_section_has_the_title_the_instruction_and_the_turns_oldest_first() {
        let state = state(&[
            user("fix the login"),
            assistant("Done, the token was stale."),
        ]);

        let section = thread_context("Login bug", &state, &[], CONVERSATION_CAP).unwrap();

        assert_eq!(
            section,
            "\n<thread-context>\nThread title: Login bug\n\nThe conversation of this thread so far, oldest first \
             (earlier turns may be left out, long turns are shortened around …). `User (spoken):` turns are requests \
             you forwarded to the agent; `Voice conversation:` turns are what you and the user said in an earlier \
             live session; `[used: …]` names the tools the agent ran. It is background so you follow what the user \
             refers to; questions and requests about it still go to the agent.\n\nUser: fix the login\n\nAssistant: \
             Done, the token was stale.\n</thread-context>\n"
        );
    }

    // spec: DMN-105
    #[test]
    fn an_untitled_thread_has_no_title_line() {
        let section = thread_context(" ", &state(&[user("hi")]), &[], CONVERSATION_CAP).unwrap();

        assert!(!section.contains("Thread title"));
        assert_eq!(conversation(&section), vec!["User: hi"]);
    }

    // spec: DMN-105
    #[test]
    fn thinking_tool_output_and_synthetic_prompts_are_left_out_tools_are_named() {
        let state = state(&[
            json!({ "role": "user", "content": [
                { "type": "text", "text": "what is in this screenshot?" },
                { "type": "image", "data": "AAAA", "mimeType": "image/png" },
            ] }),
            json!({ "role": "user", "content": "a reminder omp injected", "synthetic": true }),
            json!({ "role": "developer", "content": "developer note" }),
            json!({ "role": "assistant", "content": [
                { "type": "thinking", "thinking": "pondering the image" },
                { "type": "text", "text": "Let me look." },
                { "type": "toolCall", "id": "t1", "name": "read", "arguments": { "path": "a.png" } },
            ] }),
            json!({ "role": "toolResult", "toolCallId": "t1", "toolName": "read",
                    "content": [{ "type": "text", "text": "tool output" }], "isError": false }),
            json!({ "role": "assistant", "content": [
                { "type": "toolCall", "id": "t2", "name": "bash", "arguments": {} },
            ] }),
            assistant("A login form."),
        ]);

        let section = thread_context("", &state, &[], CONVERSATION_CAP).unwrap();

        assert_eq!(
            conversation(&section).join(TURN_SEPARATOR),
            "User: what is in this screenshot?\n[image]\n\nAssistant: [used: read a.png, bash]\nLet me look.\n\nA \
             login form."
        );
        for left_out in [
            "pondering",
            "tool output",
            "a reminder",
            "developer note",
            "AAAA",
        ] {
            assert!(!section.contains(left_out), "{left_out} leaked");
        }
    }

    // spec: DMN-105
    #[test]
    fn consecutive_messages_of_one_role_are_one_turn() {
        let turns = turns(
            &[user("a"), user("b"), assistant("c"), assistant("d")]
                .map(|message| AgentMessage::from_value(message).unwrap()),
        );

        assert_eq!(turns, vec!["User: a\n\nb", "Assistant: c\n\nd"]);
    }

    // spec: DMN-105
    #[test]
    fn requests_delegated_by_voice_are_spoken_user_turns() {
        let state = state(&[
            user("fix the login"),
            assistant("Done."),
            json!({ "role": "custom", "customType": "live-delegation", "content": "run the tests",
                    "display": true, "attribution": "agent" }),
            json!({ "role": "custom", "customType": "other", "content": "an extension's note", "display": true }),
            assistant("All green."),
        ]);

        let section = thread_context("", &state, &[], CONVERSATION_CAP).unwrap();

        assert_eq!(
            conversation(&section),
            vec![
                "User: fix the login",
                "Assistant: Done.",
                "User (spoken): run the tests",
                "Assistant: All green.",
            ]
        );
    }

    // spec: DMN-105, DMN-113
    #[test]
    fn an_earlier_voice_conversation_is_one_turn() {
        let state = state(&[
            user("fix the login"),
            json!({ "role": "custom", "customType": "omfp-voice", "display": true,
                    "content": "Voice conversation · 2 turns\n(…)\nUser: is it done?\nAssistant: Yes.",
                    "details": { "turns": [
                        { "role": "user", "text": "is it done?" },
                        { "role": "assistant", "text": "Yes." },
                    ] } }),
        ]);

        let section = thread_context("", &state, &[], CONVERSATION_CAP).unwrap();

        assert_eq!(
            conversation(&section),
            vec![
                "User: fix the login",
                "Voice conversation:\nUser: is it done?\nAssistant: Yes.",
            ]
        );
    }

    // spec: DMN-105, DMN-113
    #[test]
    fn a_conversation_not_in_the_thread_yet_comes_last() {
        let spoken = Spoken::from_lines(&[omfp_core::LiveLine {
            role: omp_rpc::LiveRole::User,
            turn: 1,
            text: "and the logout?".into(),
            r#final: true,
        }])
        .unwrap();

        let section = thread_context(
            "",
            &state(&[user("fix the login")]),
            &[spoken],
            CONVERSATION_CAP,
        )
        .unwrap();

        assert_eq!(
            conversation(&section),
            vec![
                "User: fix the login",
                "Voice conversation:\nUser: and the logout?",
            ]
        );
    }

    // spec: DMN-105
    #[test]
    fn a_compaction_summary_comes_first_within_its_budget() {
        let summary = format!("We fixed the login. {}", "y".repeat(SUMMARY_CAP));
        let state = state(&[
            user("before the compaction"),
            json!({ "role": "compactionSummary", "summary": summary, "tokensBefore": 1000 }),
            user("after it"),
        ]);

        let section = thread_context("", &state, &[], CONVERSATION_CAP).unwrap();
        let parts = conversation(&section);

        assert_eq!(parts.len(), 2);
        assert!(
            parts[0].starts_with("Summary of the earlier conversation:\nWe fixed the login. yyy")
        );
        assert!(parts[0].ends_with("y…"));
        assert_eq!(
            parts[0].chars().count(),
            "Summary of the earlier conversation:\n".len() + SUMMARY_CAP
        );
        assert_eq!(parts[1], "User: after it");
    }

    // spec: DMN-105
    #[test]
    fn the_cap_keeps_the_most_recent_whole_turns() {
        let turns: Vec<String> = ["User: 0123456789", "Assistant: abcdef", "User: xyz"]
            .map(str::to_owned)
            .into();
        // "Assistant: abcdef" (17) + separator (2) + "User: xyz" (9) = 28.
        assert_eq!(recent(&turns, 28), vec!["Assistant: abcdef", "User: xyz"]);
        assert_eq!(recent(&turns, 27), vec!["User: xyz"]);
        assert_eq!(recent(&turns, 1_000), turns);
    }

    // spec: DMN-105
    #[test]
    fn a_long_turn_keeps_its_start_and_its_end() {
        assert_eq!(clip("User: ", "0123456789ééé", 13), "User: 012…ééé");
        assert_eq!(clip("User: ", "short", 13), "User: short");

        let long = format!("start {} end", "x".repeat(TURN_CAP));
        let turns =
            turns(&[assistant(&long)].map(|message| AgentMessage::from_value(message).unwrap()));
        assert_eq!(turns[0].chars().count(), TURN_CAP);
        assert!(turns[0].starts_with("Assistant: start xxx"));
        assert!(turns[0].contains('…'));
        assert!(turns[0].ends_with("xxx end"));
    }

    // spec: DMN-105
    #[test]
    fn one_long_answer_no_longer_pushes_the_conversation_out() {
        let mut messages = vec![user("first")];
        messages.push(assistant(&"x".repeat(CONVERSATION_CAP)));
        messages.push(user("last"));

        let parts =
            conversation(&thread_context("", &state(&messages), &[], CONVERSATION_CAP).unwrap());

        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "User: first");
        assert_eq!(parts[2], "User: last");
    }

    // spec: DMN-105
    #[test]
    fn the_cap_applies_to_the_section() {
        let messages: Vec<Value> = (0..40)
            .map(|turn| {
                if turn % 2 == 0 {
                    user(&format!("question {turn}"))
                } else {
                    assistant(&format!("answer {turn} {}", "x".repeat(TURN_CAP)))
                }
            })
            .collect();

        let parts =
            conversation(&thread_context("", &state(&messages), &[], CONVERSATION_CAP).unwrap());

        let [.., question, answer] = parts.as_slice() else {
            panic!("too few turns: {parts:?}");
        };
        assert_eq!(question, "User: question 38");
        assert!(answer.starts_with("Assistant: answer 39 "));
        assert!(parts.join(TURN_SEPARATOR).chars().count() <= CONVERSATION_CAP);
        assert!(!parts.iter().any(|part| part.contains("question 0")));
    }

    // spec: DMN-105
    #[test]
    fn template_tags_in_the_title_and_the_turns_are_escaped() {
        let text = "render {{firstName}} and {{{raw}}} or {% if x %}{# note #}{{#if y}}";
        let state = state(&[user(text)]);

        let section = thread_context("{{title}}", &state, &[], CONVERSATION_CAP).unwrap();

        assert!(section.contains(r#"Thread title: {{ "{{" }}title}}"#));
        assert!(section.contains(
            r#"User: render {{ "{{" }}firstName}} and {{ "{{" }}{raw}}} or {{ "{%" }} if x %}{{ "{#" }} note #}{{ "{{" }}#if y}}"#
        ));
        // Outside the escapes no tag opens.
        let outside = ESCAPES
            .iter()
            .fold(section, |text, (_, literal)| text.replace(literal, ""));
        for opener in ["{{", "{%", "{#"] {
            assert!(!outside.contains(opener), "{opener} in {outside}");
        }
    }

    // spec: DMN-105, DMN-118
    #[test]
    fn unescaping_gives_back_the_text_escaped() {
        for text in [
            "",
            "{",
            "{{",
            "{{{",
            "{{{{",
            "{{%",
            "{%%}{#}",
            "a {{ \"{{\" }} b",
            "{{ \"{%\" }}",
            "}}{{-x-}}",
            "é{é{{é",
        ] {
            assert_eq!(unescape(&escape(text)), text, "{text}");
        }
    }

    fn about() -> About {
        About {
            workspace: "omfp".into(),
            folder: "/home/u/ws".into(),
            repositories: vec!["api".into(), "web".into()],
            model: None,
        }
    }

    // spec: DMN-105, DMN-117
    #[test]
    fn without_a_conversation_there_is_no_section() {
        assert_eq!(
            thread_context("Title", &ThreadState::default(), &[], CONVERSATION_CAP),
            None
        );
        let thinking_only = state(&[json!({ "role": "assistant", "content": [
            { "type": "thinking", "thinking": "hmm" },
        ] })]);
        assert_eq!(
            thread_context("Title", &thinking_only, &[], CONVERSATION_CAP),
            None
        );
        assert_eq!(
            live_instructions("Title", &about(), &thinking_only, &[]),
            format!(
                "{}\n{}",
                PROMPT.trim_end(),
                about_section(&about(), &thinking_only)
            ),
            "a new thread still says where the voice runs"
        );
    }

    // spec: DMN-105, DMN-115, DMN-117
    #[test]
    fn the_instructions_are_omfps_prompt_the_about_section_then_the_thread() {
        let state = state(&[user("hi")]);

        let instructions = live_instructions("", &about(), &state, &[]);

        assert_eq!(
            instructions,
            format!(
                "{}\n{}{}",
                PROMPT.trim_end(),
                about_section(&about(), &state),
                thread_context("", &state, &[], CONVERSATION_CAP).unwrap()
            )
        );
    }

    // spec: DMN-117
    #[test]
    fn the_about_section_names_omfp_the_workspace_and_the_agents_model() {
        let answered = state(&[
            json!({ "role": "assistant", "provider": "anthropic", "model": "claude-x",
            "content": [{ "type": "text", "text": "ok" }] }),
        ]);

        let section = about_section(&about(), &answered);

        assert!(section.starts_with("\n<about>\nYou are omfp's voice. omfp is the user's app"));
        assert!(section.contains("only your speech model is OpenAI's"));
        assert!(section.ends_with(
            "Workspace: omfp (folder /home/u/ws)\nRepositories: api, web\nAgent model: anthropic/claude-x\n</about>\n"
        ));
        let chosen = About {
            model: Some("openai/gpt-y".into()),
            repositories: Vec::new(),
            ..about()
        };
        assert!(
            about_section(&chosen, &answered)
                .ends_with("Repositories: none\nAgent model: openai/gpt-y\n</about>\n"),
            "the thread's choice wins"
        );
        assert!(!about_section(&about(), &ThreadState::default()).contains("Agent model"));
        let braces = About {
            workspace: "{{x}}".into(),
            ..about()
        };
        assert!(
            about_section(&braces, &ThreadState::default()).contains(r#"Workspace: {{ "{{" }}x}}"#)
        );
    }

    // spec: DMN-115
    #[test]
    fn the_prompt_makes_the_voice_a_relay_that_forwards() {
        assert!(PROMPT.starts_with(
            "You: omfp's voice, the realtime voice between {{firstName}} (OS account: {{username}}) and their \
             coding agent, omp, which runs on their own computer. You are a relay, not the assistant doing the work"
        ));
        assert!(PROMPT.contains("NEVER introduce yourself as ChatGPT"));
        assert!(PROMPT.contains("- In doubt, forward."));
        assert!(PROMPT.contains("NEVER answer that you do not know, say no, or ask the user back"));
        // omp's delegation protocol, in its own terms.
        for term in [
            "client delegation",
            "commentary context",
            "`\"Agent Final Message\":`",
        ] {
            assert!(PROMPT.contains(term), "{term}");
        }
        // omp renders the prompt: its variables are its only template tags.
        let rest = PROMPT
            .replace("{{firstName}}", "")
            .replace("{{username}}", "");
        for opener in ["{{", "{%", "{#"] {
            assert!(!rest.contains(opener), "{opener}");
        }
    }

    // spec: DMN-118
    #[test]
    fn the_window_gets_the_prompt_and_about_rendered_as_omp_would_without_the_thread() {
        let account = LiveUser::new("mario.rossi");
        assert_eq!(account.first_name, "mario");
        assert_eq!(LiveUser::new("").first_name, "there");
        let state = state(&[user("render {{x}}")]);
        let braces = About {
            workspace: "{{ws}} {%y%} {#z#}".into(),
            ..about()
        };
        let identity = live_identity(&braces, &state);
        assert!(live_instructions("", &braces, &state, &[]).starts_with(&identity));

        let chunks = window_context(&identity, &account);
        let text = chunks[1..chunks.len() - 1].concat();

        assert!(text.starts_with(
            "You: omfp's voice, the realtime voice between mario (OS account: mario.rossi) and their coding agent"
        ));
        assert!(
            text.contains("Workspace: {{ws}} {%y%} {#z#} (folder"),
            "{text}"
        );
        assert!(!text.contains("render") && !text.contains("<thread-context>"));
        assert!(!text.contains(r#"{{ ""#));
        assert!(!text.contains("{{firstName}}") && !text.contains("{{username}}"));
    }

    // spec: DMN-118
    #[test]
    fn the_window_context_comes_in_appends_of_at_most_500_bytes() {
        let long_line = "é".repeat(400);
        let instructions = format!("short line\n{long_line}\nlast\n");

        let chunks = window_context(&instructions, &LiveUser::new("u"));

        assert_eq!(chunks.first().map(String::as_str), Some(SETUP_START));
        assert_eq!(chunks.last().map(String::as_str), Some(SETUP_END));
        let body = &chunks[1..chunks.len() - 1];
        assert_eq!(body.concat(), instructions, "nothing lost, in order");
        assert!(chunks.iter().all(|chunk| chunk.len() <= 500), "{chunks:?}");
        assert_eq!(body[0], "short line\n", "a line that fits is not cut");
        assert!(body.len() >= 3);
        assert_eq!(
            window_context("", &LiveUser::new("u")),
            Vec::<String>::new()
        );
    }
}
