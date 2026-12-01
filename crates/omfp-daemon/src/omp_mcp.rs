//! The MCP servers of a workspace (M13): the workspace's config files omp 19.4.0 reads, parsed by the daemon in
//! omp's precedence order (DMN-190), the entry of one remote server the daemon calls itself (DMN-351), the `/mcp`
//! commands that would make omp write its user config, refused (DMN-350), and the reply of omp's `/mcp test <name>`,
//! the one check of a server omp offers over RPC (DMN-191).
//!
//! MCP servers belong to a workspace: omfp reads no user-level config (omfp's profile `agent/mcp.json`; since 19.3.0
//! omp itself reads no other tool's user config) and never has omp write one. Servers of installed plugins and
//! extension packages belong to no workspace either. omp has no RPC command or frame for its live MCP state:
//! `get_state` lists no MCP tool (they are `xd://` devices), `/mcp list` reads the same config files, `/mcp reload`
//! only refreshes the command list, `/mcp reconnect` is refused outside the TUI and `o2ctl mcp` (19.4.0) is served
//! only to the model's `bash` tool, not to RPC `bash` (spike in 07-roadmap, M13).

use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use omfp_protocol::{McpServer, McpSource, McpState, McpTransport, RestartReason};
use serde::Deserializer;
use serde::de::{DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

/// omp's project config of `workspace`, the file `/mcp add` writes and `/mcp test` reads.
#[must_use]
pub fn project_config(workspace: &Path) -> PathBuf {
    workspace.join(".omp").join("mcp.json")
}

/// How omp reads the servers of one config file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    /// JSON `mcpServers` in omp's own shape, `${VAR}` placeholders expanded (omp's, Claude Code's, the root files).
    McpServers,
    /// Codex's TOML `[mcp_servers.<name>]` tables (omp `discovery/codex.ts`).
    Codex,
    /// `OpenCode`'s JSONC `mcp` map, or `mcp.servers`, after `{env:…}`/`{file:…}` substitution
    /// (`discovery/opencode.ts`).
    OpenCode,
}

/// One config file omp reads, and how.
struct ConfigFile {
    path: PathBuf,
    tool: &'static str,
    format: Format,
    /// omp's `/mcp test` sees its servers: the workspace's `.omp/mcp.json`.
    checkable: bool,
}

/// A group of config files of one source.
enum Group {
    /// Every file, each name from the first file defining it.
    Every(Vec<ConfigFile>),
    /// Only the first file that defines servers (Claude Code).
    First(Vec<ConfigFile>),
    /// Layers deep-merged per server, later ones overriding earlier ones (`OpenCode`); an entry's file is the last
    /// layer defining it.
    Merged(Vec<ConfigFile>),
}

fn file(path: PathBuf, tool: &'static str, format: Format) -> ConfigFile {
    ConfigFile {
        path,
        tool,
        format,
        checkable: false,
    }
}

/// The workspace's files omp reads, in its precedence order (omp `docs/mcp-config.md`, "Discovery and precedence"):
/// omp's own, Claude Code's, Codex's, `OpenCode`'s, then the root `mcp.json` and `.mcp.json` fallbacks. Since 19.3.0
/// omp reads no Gemini CLI, Cursor, Windsurf, VS Code or Cline config.
fn config_files(workspace: &Path) -> Vec<Group> {
    let omp = workspace.join(".omp");
    let claude = workspace.join(".claude");
    let opencode = |path: PathBuf| file(path, "opencode", Format::OpenCode);
    vec![
        Group::Every(vec![
            ConfigFile {
                checkable: true,
                ..file(omp.join("mcp.json"), "omp", Format::McpServers)
            },
            file(omp.join(".mcp.json"), "omp", Format::McpServers),
        ]),
        Group::First(vec![
            file(claude.join(".mcp.json"), "claude", Format::McpServers),
            file(claude.join("mcp.json"), "claude", Format::McpServers),
        ]),
        Group::Every(vec![file(
            workspace.join(".codex").join("config.toml"),
            "codex",
            Format::Codex,
        )]),
        Group::Merged(vec![
            opencode(workspace.join("opencode.json")),
            opencode(workspace.join("opencode.jsonc")),
            opencode(workspace.join(".opencode").join("opencode.json")),
            opencode(workspace.join(".opencode").join("opencode.jsonc")),
        ]),
        Group::Every(vec![
            file(workspace.join("mcp.json"), "omp", Format::McpServers),
            file(workspace.join(".mcp.json"), "omp", Format::McpServers),
        ]),
    ]
}

/// Descends `key` in a JSON document and collects the object there as entries in file order: omp keeps the order a
/// file lists its servers in, `serde_json::Map` would sort them.
struct Entries<'k> {
    key: &'k [&'k str],
}

impl<'de> DeserializeSeed<'de> for Entries<'_> {
    type Value = Option<Vec<(String, Value)>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Entries<'_> {
    type Value = Option<Vec<(String, Value)>>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut found = None;
        match self.key.split_first() {
            None => {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry::<String, Value>()? {
                    entries.push(entry);
                }
                found = Some(entries);
            }
            Some((first, rest)) => {
                while let Some(name) = map.next_key::<String>()? {
                    if name == *first {
                        found = map.next_value_seed(Entries { key: rest })?;
                    } else {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
        }
        Ok(found)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
}

/// The process's environment: the daemon's omps inherit it.
fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// The entries of the JSON object at `key` in `text`, in file order, if it has any.
fn json_servers(text: &str, key: &[&str]) -> Option<Vec<(String, Value)>> {
    let mut deserializer = serde_json::Deserializer::from_str(text);
    let entries = Entries { key }.deserialize(&mut deserializer).ok()??;
    deserializer.end().ok()?;
    (!entries.is_empty()).then_some(entries)
}

/// The server entries of a config file as written (`OpenCode`'s after substitution), in file order, if it has any.
fn servers_of(
    file: &ConfigFile,
    env: &impl Fn(&str) -> Option<String>,
) -> Option<Vec<(String, Value)>> {
    let text = std::fs::read_to_string(&file.path).ok()?;
    match file.format {
        Format::McpServers => json_servers(&text, &["mcpServers"]),
        Format::Codex => codex_servers(&text),
        Format::OpenCode => {
            let text = strip_jsonc(&opencode_substitute(&text, &file.path, env));
            let entries = json_servers(&text, &["mcp"])?;
            // `OpenCode` v2 nests the servers under `mcp.servers`; a flat server named `servers` has a command or URL.
            let nested = entries
                .iter()
                .any(|(name, value)| name == "servers" && nests_servers(value));
            if nested {
                json_servers(&text, &["mcp", "servers"])
            } else {
                Some(entries)
            }
        }
    }
}

/// Whether `OpenCode` takes the `servers` entry of `mcp` as the server map of a v2 config: unless it is a server of its
/// own, with a command or URL.
fn nests_servers(value: &Value) -> bool {
    let Some(servers) = value.as_object() else {
        return false;
    };
    let command = servers.get("command");
    !matches!(command, Some(Value::String(_) | Value::Array(_)))
        && !servers.get("url").is_some_and(Value::is_string)
}

/// The `[mcp_servers.<name>]` tables of a Codex `config.toml`, in file order, as JSON.
fn codex_servers(text: &str) -> Option<Vec<(String, Value)>> {
    let document = text.parse::<toml_edit::DocumentMut>().ok()?;
    let servers: Vec<(String, Value)> = document
        .get("mcp_servers")?
        .as_table_like()?
        .iter()
        .map(|(name, item)| (name.to_owned(), toml_item(item)))
        .collect();
    (!servers.is_empty()).then_some(servers)
}

fn toml_item(item: &toml_edit::Item) -> Value {
    match item {
        toml_edit::Item::None => Value::Null,
        toml_edit::Item::Value(value) => toml_value(value),
        toml_edit::Item::Table(table) => toml_table(table),
        toml_edit::Item::ArrayOfTables(tables) => tables.iter().map(toml_table).collect(),
    }
}

fn toml_table(table: &toml_edit::Table) -> Value {
    Value::Object(
        table
            .iter()
            .map(|(key, item)| (key.to_owned(), toml_item(item)))
            .collect(),
    )
}

fn toml_value(value: &toml_edit::Value) -> Value {
    match value {
        toml_edit::Value::String(text) => Value::String(text.value().clone()),
        toml_edit::Value::Integer(number) => Value::from(*number.value()),
        toml_edit::Value::Float(number) => Value::from(*number.value()),
        toml_edit::Value::Boolean(flag) => Value::Bool(*flag.value()),
        toml_edit::Value::Datetime(time) => Value::String(time.value().to_string()),
        toml_edit::Value::Array(items) => items.iter().map(toml_value).collect(),
        toml_edit::Value::InlineTable(table) => Value::Object(
            table
                .iter()
                .map(|(key, value)| (key.to_owned(), toml_value(value)))
                .collect(),
        ),
    }
}

/// `text` with each `<open>NAME}` token (`NAME` not empty) replaced by `replace(text before the token, NAME)`;
/// `None` keeps the token.
fn replace_tokens(
    text: &str,
    open: &str,
    mut replace: impl FnMut(&str, &str) -> Option<String>,
) -> String {
    let mut out = String::with_capacity(text.len());
    let (mut done, mut from) = (0, 0);
    while let Some(found) = text[from..].find(open) {
        let start = from + found;
        let name_start = start + open.len();
        let Some(length) = text[name_start..].find('}') else {
            break;
        };
        let end = name_start + length + 1;
        from = if length == 0 { name_start } else { end };
        if length == 0 {
            continue;
        }
        if let Some(value) = replace(&text[..start], &text[name_start..end - 1]) {
            out.push_str(&text[done..start]);
            out.push_str(&value);
            done = end;
        }
    }
    out.push_str(&text[done..]);
    out
}

/// `text` with `OpenCode`'s config variables replaced as omp does before parsing it: `{env:NAME}` by the variable
/// (empty when unset), `{file:path}` by the file's trimmed content, JSON-escaped (relative to `path`'s folder, `~/`
/// to the home; a missing file gives nothing), except on a `//` comment line.
fn opencode_substitute(text: &str, path: &Path, env: &impl Fn(&str) -> Option<String>) -> String {
    let env_value = |_: &str, name: &str| Some(env(name).unwrap_or_default());
    let expanded = replace_tokens(text, "{env:", env_value);
    let folder = path.parent().unwrap_or(Path::new(""));
    replace_tokens(&expanded, "{file:", |before, name| {
        let line = &before[before.rfind('\n').map_or(0, |at| at + 1)..];
        if line.trim_start().starts_with("//") {
            return None;
        }
        let file = match (name.strip_prefix("~/"), env("HOME")) {
            (Some(rest), Some(home)) => Path::new(&home).join(rest),
            _ => folder.join(name),
        };
        let content = std::fs::read_to_string(file).unwrap_or_default();
        let quoted = serde_json::to_string(content.trim()).unwrap_or_default();
        Some(
            quoted
                .get(1..quoted.len().saturating_sub(1))
                .unwrap_or_default()
                .to_owned(),
        )
    })
}

/// JSONC `text` as JSON: comments dropped, and commas before a closing bracket or brace.
fn strip_jsonc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;
    while let Some(c) = chars.next() {
        if in_string {
            out.push(c);
            if c == '\\' {
                out.extend(chars.next());
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match (c, chars.peek().copied()) {
            ('"', _) => {
                in_string = true;
                out.push(c);
            }
            ('/', Some('/')) => while chars.next_if(|next| *next != '\n').is_some() {},
            ('/', Some('*')) => {
                chars.next();
                let mut last = '\0';
                for next in chars.by_ref() {
                    if last == '*' && next == '/' {
                        break;
                    }
                    last = next;
                }
                out.push(' ');
            }
            (']' | '}', _) => {
                let end = out.trim_end().len();
                if out[..end].ends_with(',') {
                    out.remove(end - 1);
                }
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// One server entry of the workspace and the file that defines it, as written there.
struct Entry {
    path: PathBuf,
    tool: &'static str,
    format: Format,
    checkable: bool,
    name: String,
    config: Map<String, Value>,
}

/// Adds the server entries of `file` whose names no earlier file defined.
fn add(found: &mut Vec<Entry>, file: &ConfigFile, servers: Vec<(String, Value)>) {
    for (name, config) in servers {
        let Value::Object(config) = config else {
            continue;
        };
        if found.iter().any(|entry| entry.name == name) {
            continue;
        }
        found.push(Entry {
            path: file.path.clone(),
            tool: file.tool,
            format: file.format,
            checkable: file.checkable,
            name,
            config,
        });
    }
}

/// `over` deep-merged into `base`: its values win, objects on both sides merge.
fn merge(base: &mut Map<String, Value>, over: Map<String, Value>) {
    for (key, value) in over {
        match value {
            Value::Object(value) if matches!(base.get(&key), Some(Value::Object(_))) => {
                if let Some(Value::Object(inner)) = base.get_mut(&key) {
                    merge(inner, value);
                }
            }
            value => {
                base.insert(key, value);
            }
        }
    }
}

/// The servers of layered files, each deep-merged over its definitions in earlier layers, with the last layer
/// defining it; in the order names first appear.
fn merged<'f>(
    files: &'f [ConfigFile],
    env: &impl Fn(&str) -> Option<String>,
) -> Vec<(&'f ConfigFile, String, Map<String, Value>)> {
    let mut servers: Vec<(&ConfigFile, String, Map<String, Value>)> = Vec::new();
    for file in files {
        for (name, config) in servers_of(file, env).unwrap_or_default() {
            let Value::Object(config) = config else {
                continue;
            };
            if let Some(known) = servers.iter_mut().find(|(_, known, _)| *known == name) {
                known.0 = file;
                merge(&mut known.2, config);
            } else {
                servers.push((file, name, config));
            }
        }
    }
    servers
}

/// Every server entry of the workspace in omp's precedence order, each name once from the first file defining it.
fn entries(workspace: &Path, env: &impl Fn(&str) -> Option<String>) -> Vec<Entry> {
    let mut found: Vec<Entry> = Vec::new();
    for group in config_files(workspace) {
        match group {
            Group::Every(files) => {
                for file in &files {
                    if let Some(servers) = servers_of(file, env) {
                        add(&mut found, file, servers);
                    }
                }
            }
            Group::First(files) => {
                let first = files
                    .iter()
                    .find_map(|file| Some((file, servers_of(file, env)?)));
                if let Some((file, servers)) = first {
                    add(&mut found, file, servers);
                }
            }
            Group::Merged(files) => {
                for (file, name, config) in merged(&files, env) {
                    add(&mut found, file, vec![(name, Value::Object(config))]);
                }
            }
        }
    }
    found
}

/// Whether `value` is truthy in JS, as omp's tests of a config field are.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|number| number.abs() > 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `path` as Node's `path.resolve(base, path)` gives it: joined to `base` with `.` and `..` folded; an absolute path as
/// written.
fn resolve(base: &Path, path: &str) -> String {
    if Path::new(path).is_absolute() {
        return path.to_owned();
    }
    let mut resolved = PathBuf::new();
    for component in base.join(path).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            component => resolved.push(component),
        }
    }
    resolved.to_string_lossy().into_owned()
}

/// Whether omp roots `command` as a path: it starts with `./` or `../` (either slash).
fn path_like(command: &str) -> bool {
    let rest = command
        .strip_prefix("..")
        .or_else(|| command.strip_prefix('.'));
    rest.is_some_and(|rest| rest.starts_with(['/', '\\']))
}

/// A Codex server in omp's own shape, as omp translates it: `env_vars`, `env_http_headers` and
/// `bearer_token_env_var` read from `env`, `tool_timeout_sec` in milliseconds, and the stdio paths rooted as
/// `resolvePluginStdioPaths` (`commandBase` `cwd`) roots them: a relative `cwd` against the config file's folder, a
/// `./` or `../` command against that `cwd`, else the folder.
fn codex_native(
    config: &Map<String, Value>,
    path: &Path,
    env: &impl Fn(&str) -> Option<String>,
) -> Map<String, Value> {
    let mut server = Map::new();
    if config.get("enabled") == Some(&Value::Bool(false)) {
        server.insert("enabled".into(), Value::Bool(false));
    }
    let dir = path.parent().unwrap_or(Path::new(""));
    let cwd = config
        .get("cwd")
        .and_then(Value::as_str)
        .map(|cwd| resolve(dir, cwd));
    if let Some(command) = config.get("command") {
        let base = cwd.as_deref().map_or(dir, Path::new);
        let command = match command.as_str() {
            Some(text) if path_like(text) => Value::String(resolve(base, text)),
            _ => command.clone(),
        };
        server.insert("command".into(), command);
    }
    if let Some(cwd) = cwd {
        server.insert("cwd".into(), Value::String(cwd));
    }
    for key in ["args", "url"] {
        if let Some(value) = config.get(key) {
            server.insert(key.into(), value.clone());
        }
    }
    let mut vars = config
        .get("env")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for name in config
        .get("env_vars")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if let Some(value) = env(name) {
            vars.insert(name.to_owned(), Value::String(value));
        }
    }
    if !vars.is_empty() {
        server.insert("env".into(), Value::Object(vars));
    }
    let mut headers = config
        .get("http_headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (header, name) in config
        .get("env_http_headers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if let Some(value) = name.as_str().and_then(env) {
            headers.insert(header.clone(), Value::String(value));
        }
    }
    if let Some(token) = config
        .get("bearer_token_env_var")
        .and_then(Value::as_str)
        .and_then(env)
        .filter(|token| !token.is_empty())
    {
        headers.insert(
            "Authorization".into(),
            Value::String(format!("Bearer {token}")),
        );
    }
    if !headers.is_empty() {
        server.insert("headers".into(), Value::Object(headers));
    }
    if config.get("url").is_some_and(truthy) {
        server.insert("type".into(), "http".into());
    } else if config.get("command").is_some_and(truthy) {
        server.insert("type".into(), "stdio".into());
    }
    if let Some(ms) = config
        .get("tool_timeout_sec")
        .and_then(Value::as_f64)
        .filter(|seconds| *seconds > 0.0)
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .and_then(|timeout| u64::try_from(timeout.as_millis()).ok())
    {
        server.insert("timeout".into(), ms.into());
    }
    server
}

/// An `OpenCode` server in omp's own shape, as omp translates it: `type` `local`/`remote`, `command` as a string or
/// an array (its rest before `args`), `environment` (else `env`).
fn opencode_native(config: &Map<String, Value>) -> Map<String, Value> {
    let mut server = Map::new();
    let transport = match config.get("type").and_then(Value::as_str) {
        Some("local") => Some("stdio"),
        Some("remote") => Some("http"),
        _ if config.get("url").is_some_and(truthy) => Some("http"),
        _ if config.get("command").is_some_and(truthy) => Some("stdio"),
        _ => None,
    };
    if let Some(transport) = transport {
        server.insert("type".into(), transport.into());
    }
    let strings = |value: &Value| {
        value
            .as_array()
            .filter(|items| items.iter().all(Value::is_string))
            .cloned()
    };
    let configured_args = config.get("args").and_then(strings).unwrap_or_default();
    let (command, mut args) = match config.get("command") {
        Some(Value::Array(parts)) => (parts.first(), parts.get(1..).unwrap_or_default().to_vec()),
        command => (command, Vec::new()),
    };
    args.extend(configured_args);
    if let Some(command) = command.filter(|command| command.is_string()) {
        server.insert("command".into(), command.clone());
    }
    if !args.is_empty() {
        server.insert("args".into(), Value::Array(args));
    }
    let string_map = |value: &Value| {
        value
            .as_object()
            .filter(|map| map.values().all(Value::is_string))
            .cloned()
    };
    if let Some(vars) = config
        .get("environment")
        .and_then(string_map)
        .or_else(|| config.get("env").and_then(string_map))
    {
        server.insert("env".into(), Value::Object(vars));
    }
    if let Some(url) = config.get("url").filter(|url| url.is_string()) {
        server.insert("url".into(), url.clone());
    }
    if let Some(headers) = config.get("headers").filter(|value| value.is_object()) {
        server.insert("headers".into(), headers.clone());
    }
    if let Some(enabled) = config.get("enabled") {
        server.insert("enabled".into(), enabled.clone());
    }
    if let Some(timeout) = config.get("timeout").filter(|value| value.is_number()) {
        server.insert("timeout".into(), timeout.clone());
    }
    server
}

/// An entry in omp's own shape: Codex's and `OpenCode`'s translated as omp translates them.
fn native(
    format: Format,
    config: Map<String, Value>,
    path: &Path,
    env: &impl Fn(&str) -> Option<String>,
) -> Map<String, Value> {
    match format {
        Format::McpServers => config,
        Format::Codex => codex_native(&config, path, env),
        Format::OpenCode => opencode_native(&config),
    }
}

fn disabled(config: &Map<String, Value>) -> bool {
    config.get("enabled").and_then(Value::as_bool) == Some(false)
}

/// A remote URL without its query, fragment and user info, as omp's `/mcp list` shows it.
fn redact_url(url: &str) -> String {
    let url = url.split(['?', '#']).next().unwrap_or_default();
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_owned();
    };
    let (authority, path) = rest.find('/').map_or((rest, ""), |at| rest.split_at(at));
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let path = if path == "/" { "" } else { path };
    format!("{scheme}://{host}{path}")
}

fn transport(config: &Map<String, Value>) -> McpTransport {
    match config.get("type").and_then(Value::as_str) {
        Some("http" | "streamable-http" | "streamableHttp") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        Some("stdio") => McpTransport::Stdio,
        _ if config.get("url").and_then(Value::as_str).is_some() => McpTransport::Http,
        _ => McpTransport::Stdio,
    }
}

fn transport_and_target(config: &Map<String, Value>) -> (McpTransport, String) {
    let transport = transport(config);
    let target = match transport {
        McpTransport::Stdio => {
            let command = config.get("command").and_then(Value::as_str).unwrap_or("");
            let args = config
                .get("args")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str);
            std::iter::once(command)
                .chain(args)
                .collect::<Vec<_>>()
                .join(" ")
        }
        McpTransport::Http | McpTransport::Sse => config
            .get("url")
            .and_then(Value::as_str)
            .map_or_default(redact_url),
    };
    (transport, target)
}

/// The MCP servers of `workspace`, unchecked (DMN-190): each name once, from the first file defining it, `disabled`
/// when its entry says `enabled: false`.
#[must_use]
pub fn configured(workspace: &Path) -> Vec<McpServer> {
    entries(workspace, &process_env)
        .into_iter()
        .map(|entry| {
            let config = native(entry.format, entry.config, &entry.path, &process_env);
            let (transport, target) = transport_and_target(&config);
            let disabled = disabled(&config);
            McpServer {
                // `/mcp test` takes the first word as the name and skips disabled entries.
                checkable: entry.checkable
                    && !disabled
                    && !entry.name.contains(char::is_whitespace),
                name: entry.name,
                transport,
                target,
                source: McpSource {
                    workspace_path: entry
                        .path
                        .strip_prefix(workspace)
                        .ok()
                        .map(|path| path.to_string_lossy().into_owned()),
                    path: entry.path.to_string_lossy().into_owned(),
                    tool: entry.tool.to_owned(),
                },
                state: if disabled {
                    McpState::Disabled
                } else {
                    McpState::Configured
                },
                tools: None,
                error: None,
            }
        })
        .collect()
}

/// The server entries of every MCP config file of `workspace`, as a hash: a change means omp would load other servers
/// or other settings of one (DMN-201). Only the server sections count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfigFingerprint(u64);

/// The [`ConfigFingerprint`] of the files [`configured`] reads now.
#[must_use]
pub fn fingerprint(workspace: &Path) -> ConfigFingerprint {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::hash::DefaultHasher::new();
    for group in config_files(workspace) {
        let (Group::Every(files) | Group::First(files) | Group::Merged(files)) = group;
        for file in files {
            file.path.hash(&mut hasher);
            servers_of(&file, &process_env)
                .unwrap_or_default()
                .iter()
                .map(|(name, config)| (name.as_str(), config.to_string()))
                .for_each(|entry| entry.hash(&mut hasher));
        }
    }
    ConfigFingerprint(hasher.finish())
}

/// `${VAR}` and `${VAR:-default}` in `text` replaced as omp's discovery does: a set variable gives its value (an empty
/// one too, except under `:-`), else the default, else the placeholder stays as written.
fn expand_env(text: &str, env: &impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let inner = &after[..end];
        let (name, default) = match inner.split_once(":-") {
            Some((name, default)) => (name, Some(default)),
            None => (inner, None),
        };
        if name.is_empty() || name.contains(':') {
            out.push_str(&rest[start..start + 3 + end]);
        } else {
            match (env(name), default) {
                (Some(value), default) if default.is_none() || !value.is_empty() => {
                    out.push_str(&value);
                }
                (_, Some(default)) => out.push_str(default),
                (_, None) => out.push_str(&rest[start..start + 3 + end]),
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

fn expand_env_deep(value: &mut Value, env: &impl Fn(&str) -> Option<String>) {
    match value {
        Value::String(text) => *text = expand_env(text, env),
        Value::Array(items) => items.iter_mut().for_each(|item| expand_env_deep(item, env)),
        Value::Object(map) => map.values_mut().for_each(|item| expand_env_deep(item, env)),
        _ => {}
    }
}

/// A server's `auth` block (omp's `MCPAuthConfig`): which stored credential it uses and, for credentials that do not
/// carry their own, how to refresh it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Auth {
    /// `type: "oauth"`; an `apikey` server uses no stored credential.
    pub oauth: bool,
    pub credential_id: Option<String>,
    pub token_url: Option<String>,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub resource: Option<String>,
}

/// The entry of one remote server of the workspace, environment variables expanded (DMN-351).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Remote {
    pub name: String,
    /// `Http` (Streamable HTTP) or `Sse` (the legacy HTTP+SSE transport).
    pub transport: McpTransport,
    pub url: String,
    /// The configured headers, each value as written: `!command`, the name of an environment variable, or literal.
    pub headers: Vec<(String, String)>,
    /// `headerPolicy: "origin-locked"`: the header values are literal.
    pub literal_headers: bool,
    pub auth: Option<Auth>,
    /// The entry's `timeout` (milliseconds in the file).
    pub timeout: Option<Duration>,
}

/// Why a server of the workspace cannot be called by the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    /// No config file of the workspace defines it.
    NotFound,
    /// Its entry says `enabled: false`.
    Disabled,
    /// A stdio server: the daemon calls remote servers only.
    Stdio,
    /// A remote entry without a `url`.
    NoUrl,
}

fn text_of(config: &Map<String, Value>, key: &str) -> Option<String> {
    config
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// The remote server `name` of `workspace` as the daemon calls it (DMN-351), with `env` for `${VAR}` placeholders.
///
/// # Errors
///
/// Why the server cannot be called: unknown, disabled, stdio, or without a URL.
pub fn remote(
    workspace: &Path,
    name: &str,
    env: &impl Fn(&str) -> Option<String>,
) -> Result<Remote, Unavailable> {
    let entry = entries(workspace, env)
        .into_iter()
        .find(|entry| entry.name == name)
        .ok_or(Unavailable::NotFound)?;
    let mut config = native(entry.format, entry.config, &entry.path, env);
    if disabled(&config) {
        return Err(Unavailable::Disabled);
    }
    // omp expands `${VAR}` in its own shape only: Codex and `OpenCode` entries took their variables already.
    if entry.format == Format::McpServers {
        let mut expanded = Value::Object(config);
        expand_env_deep(&mut expanded, env);
        let Value::Object(expanded) = expanded else {
            return Err(Unavailable::NotFound);
        };
        config = expanded;
    }
    let transport = transport(&config);
    if transport == McpTransport::Stdio {
        return Err(Unavailable::Stdio);
    }
    let url = text_of(&config, "url").ok_or(Unavailable::NoUrl)?;
    let headers = config
        .get("headers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
        .collect();
    let auth = config
        .get("auth")
        .and_then(Value::as_object)
        .map(|auth| Auth {
            oauth: auth.get("type").and_then(Value::as_str) == Some("oauth"),
            credential_id: text_of(auth, "credentialId"),
            token_url: text_of(auth, "tokenUrl"),
            client_id: text_of(auth, "clientId"),
            client_secret: text_of(auth, "clientSecret"),
            resource: text_of(auth, "resource"),
        });
    let timeout = match config.get("timeout") {
        Some(Value::Number(ms)) => ms.as_u64(),
        Some(Value::String(ms)) => ms.trim().parse().ok(),
        _ => None,
    }
    .filter(|ms| *ms > 0)
    .map(Duration::from_millis);
    Ok(Remote {
        name: entry.name,
        transport,
        url,
        headers,
        literal_headers: config.get("headerPolicy").and_then(Value::as_str)
            == Some("origin-locked"),
        auth,
        timeout,
    })
}

/// Whether prompt `text` is a `/mcp` command omp would answer by writing its user MCP config (DMN-350): any `--scope
/// user` (before a `--` that starts a stdio command), and `/mcp enable|disable <name>` of a server the workspace's
/// `.omp/mcp.json` does not define (omp then edits the user config's entry or its `disabledServers`/`enabledServers`).
#[must_use]
pub fn writes_user_config(workspace: &Path, text: &str) -> bool {
    let mut words = text.split_whitespace();
    if words.next() != Some("/mcp") {
        return false;
    }
    let Some(verb) = words.next() else {
        return false;
    };
    let options: Vec<&str> = words.take_while(|word| *word != "--").collect();
    if options.windows(2).any(|pair| pair == ["--scope", "user"]) {
        return true;
    }
    match (verb, options.first()) {
        ("enable" | "disable", Some(name)) => !std::fs::read_to_string(project_config(workspace))
            .ok()
            .and_then(|text| json_servers(&text, &["mcpServers"]))
            .unwrap_or_default()
            .iter()
            .any(|(defined, _)| defined == name),
        _ => false,
    }
}

/// Why one `command_output` text of omp says the thread's omp must connect anew to get new MCP tools (DMN-202,
/// DMN-228): `✓ Reauthorized "<name>" …` (over RPC omp applies the credential on the next connection, unless it says
/// it reconnected the server itself) or `Added MCP server "<name>" …` (`/mcp add` wrote a config file).
#[must_use]
pub fn restart_reason(text: &str) -> Option<RestartReason> {
    if text.starts_with("✓ Reauthorized \"") && !text.trim_end().ends_with("Server reconnected.")
    {
        Some(RestartReason::McpReauth)
    } else if text.starts_with("Added MCP server \"") {
        Some(RestartReason::McpConfig)
    } else {
        None
    }
}

/// omp's answer to `/mcp test <name>` (DMN-191).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Check {
    /// `Server "<name>" connected (<n> tools).`
    Connected(u32),
    /// `Connection to "<name>" failed: <error>`
    Failed(String),
    /// `Server "<name>" not found. …`: omp's own files do not define it (any more).
    NotFound,
}

/// The check of server `name` in one `command_output` text of omp, if it is one.
#[must_use]
pub fn parse_check(name: &str, text: &str) -> Option<Check> {
    let quoted = format!("\"{name}\"");
    if let Some(rest) = text.strip_prefix(&format!("Server {quoted} connected (")) {
        let count = rest.split_once(" tool")?.0;
        return count.parse().ok().map(Check::Connected);
    }
    if text.starts_with(&format!("Server {quoted} not found")) {
        return Some(Check::NotFound);
    }
    let error = text.strip_prefix(&format!("Connection to {quoted} failed: "))?;
    Some(Check::Failed(error.trim().to_owned()))
}

/// The server with its check applied (PRT-114).
#[must_use]
pub fn checked(mut server: McpServer, check: Option<Check>) -> McpServer {
    match check {
        Some(Check::Connected(tools)) => {
            server.state = McpState::Connected;
            server.tools = Some(tools);
        }
        Some(Check::Failed(error)) => {
            server.state = McpState::Failed;
            server.error = Some(error);
        }
        Some(Check::NotFound) | None => {}
    }
    server
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn workspace() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        (root, workspace)
    }

    fn summary(servers: &[McpServer]) -> Vec<(String, &str, McpState, bool)> {
        servers
            .iter()
            .map(|server| {
                (
                    server.name.clone(),
                    server.source.tool.as_str(),
                    server.state,
                    server.checkable,
                )
            })
            .collect()
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    // spec: DMN-190
    #[test]
    fn servers_come_from_the_workspace_files_in_omp_order_each_name_once() {
        let (root, ws) = workspace();
        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{"docs":{"type":"http","url":"https://user:pw@docs.example/mcp?key=s3cret"}}}"#,
        );
        write(
            &ws.join(".omp/.mcp.json"),
            r#"{"mcpServers":{"docs":{"command":"ignored"},"fs":{"command":"npx","args":["-y","fs-server"]}}}"#,
        );
        write(
            &ws.join(".claude/.mcp.json"),
            r#"{"mcpServers":{"old":{"command":"old-server","enabled":false},"fs":{"command":"shadowed"}}}"#,
        );
        write(
            &ws.join(".claude/mcp.json"),
            r#"{"mcpServers":{"skipped":{"command":"x"}}}"#,
        );
        write(
            &ws.join(".codex/config.toml"),
            "model = \"o3\"\n\n[mcp_servers.search]\nurl = \"https://search.example/mcp\"\n\n\
             [mcp_servers.git]\ncommand = \"git-mcp\"\nargs = [\"--repo\", \".\"]\nenabled = false\n",
        );
        write(
            &ws.join("opencode.json"),
            r#"{"mcp":{"remote":{"type":"remote","url":"https://sse.example/"},"tool":{"type":"local","command":["tool-mcp","--stdio"]},"fs":{"command":"shadowed"}}}"#,
        );
        write(
            &ws.join(".opencode/opencode.jsonc"),
            "{\n  // switched off here\n  \"mcp\": { \"tool\": { \"enabled\": false, }, },\n}\n",
        );
        // Since omp 19.3 these tools' configs are not read.
        write(
            &ws.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"cursor":{"type":"sse","url":"https://cursor.example/"}}}"#,
        );
        write(
            &ws.join(".vscode/mcp.json"),
            r#"{"mcp":{"servers":{"code":{"command":"code-mcp"}}}}"#,
        );
        write(
            &ws.join("mcp.json"),
            r#"{"mcpServers":{"root":{"command":"r"}}}"#,
        );
        write(
            &ws.join(".mcp.json"),
            r#"{"mcpServers":{"root":{"command":"shadowed"},"dot":{"command":"d"}}}"#,
        );
        // User-level configs belong to no workspace: never read.
        write(
            &root.path().join("home/.claude.json"),
            r#"{"mcpServers":{"user":{"command":"u"}}}"#,
        );

        let servers = configured(&ws);

        assert_eq!(
            summary(&servers),
            vec![
                ("docs".into(), "omp", McpState::Configured, true),
                ("fs".into(), "omp", McpState::Configured, false),
                ("old".into(), "claude", McpState::Disabled, false),
                ("search".into(), "codex", McpState::Configured, false),
                ("git".into(), "codex", McpState::Disabled, false),
                ("remote".into(), "opencode", McpState::Configured, false),
                ("tool".into(), "opencode", McpState::Disabled, false),
                ("root".into(), "omp", McpState::Configured, false),
                ("dot".into(), "omp", McpState::Configured, false),
            ]
        );
        assert_eq!(servers[0].transport, McpTransport::Http);
        assert_eq!(servers[0].target, "https://docs.example/mcp");
        assert_eq!(
            servers[0].source.workspace_path.as_deref(),
            Some(".omp/mcp.json")
        );
        assert_eq!(servers[1].transport, McpTransport::Stdio);
        assert_eq!(servers[1].target, "npx -y fs-server");
        assert_eq!(
            (servers[3].transport, servers[3].target.as_str()),
            (McpTransport::Http, "https://search.example/mcp")
        );
        assert_eq!(
            (servers[4].transport, servers[4].target.as_str()),
            (McpTransport::Stdio, "git-mcp --repo .")
        );
        assert_eq!(
            (servers[5].transport, servers[5].target.as_str()),
            (McpTransport::Http, "https://sse.example")
        );
        assert_eq!(
            (servers[6].transport, servers[6].target.as_str()),
            (McpTransport::Stdio, "tool-mcp --stdio")
        );
        // A merged `OpenCode` server comes from the last layer defining it.
        assert_eq!(
            servers[6].source.workspace_path.as_deref(),
            Some(".opencode/opencode.jsonc")
        );
    }

    // spec: DMN-351
    #[test]
    fn codex_and_opencode_entries_take_their_variables_as_omp_does() {
        let (_root, ws) = workspace();
        write(
            &ws.join(".codex/config.toml"),
            "[mcp_servers.linear]\nurl = \"https://linear.example/mcp\"\n\
             http_headers = { \"X-Team\" = \"core\" }\n\
             env_http_headers = { \"X-Key\" = \"LINEAR_KEY\", \"X-Unset\" = \"UNSET\" }\n\
             bearer_token_env_var = \"LINEAR_TOKEN\"\ntool_timeout_sec = 2.5\n",
        );
        write(&ws.join("secret.txt"), "  s3\"cret\n");
        write(
            &ws.join("opencode.jsonc"),
            "{\n  // {file:missing.txt} is a comment\n  \"mcp\": { \"servers\": {\n    \"docs\": {\n      \
             \"type\": \"remote\",\n      \"url\": \"https://{env:HOST}/docs\",\n      \
             \"headers\": { \"X-File\": \"{file:secret.txt}\", \"X-Empty\": \"{env:UNSET}\" },\n    },\n  } },\n}\n",
        );
        let env = |name: &str| match name {
            "HOST" => Some("mcp.example".to_owned()),
            "LINEAR_KEY" => Some("key".to_owned()),
            "LINEAR_TOKEN" => Some("token".to_owned()),
            _ => None,
        };
        let sorted = |mut headers: Vec<(String, String)>| {
            headers.sort();
            headers
        };
        let owned = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect::<Vec<_>>()
        };

        let linear = remote(&ws, "linear", &env).unwrap();
        assert_eq!(
            (linear.transport, linear.url.as_str()),
            (McpTransport::Http, "https://linear.example/mcp")
        );
        assert_eq!(
            sorted(linear.headers),
            owned(&[
                ("Authorization", "Bearer token"),
                ("X-Key", "key"),
                ("X-Team", "core"),
            ])
        );
        assert_eq!(linear.timeout, Some(Duration::from_millis(2500)));

        let docs = remote(&ws, "docs", &env).unwrap();
        assert_eq!(
            (docs.transport, docs.url.as_str()),
            (McpTransport::Http, "https://mcp.example/docs")
        );
        assert_eq!(
            sorted(docs.headers),
            owned(&[("X-Empty", ""), ("X-File", "s3\"cret")])
        );
    }

    // spec: DMN-190
    #[test]
    fn codex_stdio_paths_are_rooted_as_omp_roots_them() {
        let (_root, ws) = workspace();
        write(
            &ws.join(".codex/config.toml"),
            "[mcp_servers.rel]\ncwd = \"server\"\ncommand = \"./bin/mcp\"\n\n\
             [mcp_servers.up]\ncommand = \"../tools/mcp\"\nargs = [\"--stdio\"]\n\n\
             [mcp_servers.abs]\ncwd = \"/opt/mcp\"\ncommand = \"./run\"\n\n\
             [mcp_servers.bare]\ncwd = \"server\"\ncommand = \"npx\"\n",
        );
        let codex = ws.join(".codex");
        let targets: Vec<String> = configured(&ws)
            .into_iter()
            .map(|server| server.target)
            .collect();

        assert_eq!(
            targets,
            vec![
                codex.join("server/bin/mcp").to_string_lossy().into_owned(),
                format!("{} --stdio", ws.join("tools/mcp").display()),
                "/opt/mcp/run".to_owned(),
                "npx".to_owned(),
            ]
        );
    }

    // spec: DMN-190
    #[test]
    fn unreadable_files_are_skipped_and_names_with_spaces_cannot_be_checked() {
        let (_root, ws) = workspace();
        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{"a":{"command":"a","enabled":false},"two words":{"command":"b"}}}"#,
        );
        write(&ws.join(".omp/.mcp.json"), "{ not json");

        assert_eq!(
            summary(&configured(&ws)),
            vec![
                ("a".into(), "omp", McpState::Disabled, false),
                ("two words".into(), "omp", McpState::Configured, false),
            ]
        );
        assert_eq!(configured(Path::new("/nowhere")), Vec::new());
    }

    // spec: DMN-351
    #[test]
    fn a_remote_entry_expands_environment_placeholders_like_omp() {
        let (_root, ws) = workspace();
        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{
                "linear":{"type":"http","url":"https://${HOST}/mcp?team=${TEAM:-core}&x=${UNSET}",
                  "headers":{"X-Token":"!pass show linear","X-Env":"LINEAR_KEY","X-Lit":"${EMPTY:-fallback}"},
                  "auth":{"type":"oauth","credentialId":"mcp_oauth_abc","tokenUrl":"https://auth.example/token"},
                  "timeout":"2500"},
                "legacy":{"type":"sse","url":"https://sse.example/sse","headerPolicy":"origin-locked","timeout":0},
                "local":{"command":"fs"},
                "off":{"type":"http","url":"https://off.example","enabled":false},
                "nourl":{"type":"http"}
            }}"#,
        );
        let env = |name: &str| match name {
            "HOST" => Some("mcp.linear.app".to_owned()),
            "EMPTY" => Some(String::new()),
            _ => None,
        };

        let linear = remote(&ws, "linear", &env).unwrap();
        assert_eq!(linear.transport, McpTransport::Http);
        assert_eq!(
            linear.url,
            "https://mcp.linear.app/mcp?team=core&x=${UNSET}"
        );
        let mut headers = linear.headers.clone();
        headers.sort();
        assert_eq!(
            headers,
            vec![
                ("X-Env".to_owned(), "LINEAR_KEY".to_owned()),
                ("X-Lit".to_owned(), "fallback".to_owned()),
                ("X-Token".to_owned(), "!pass show linear".to_owned()),
            ]
        );
        assert!(!linear.literal_headers);
        assert_eq!(
            linear.auth,
            Some(Auth {
                oauth: true,
                credential_id: Some("mcp_oauth_abc".into()),
                token_url: Some("https://auth.example/token".into()),
                ..Auth::default()
            })
        );
        assert_eq!(linear.timeout, Some(Duration::from_millis(2500)));

        let legacy = remote(&ws, "legacy", &no_env).unwrap();
        assert_eq!(legacy.transport, McpTransport::Sse);
        assert!(legacy.literal_headers);
        assert_eq!((legacy.auth, legacy.timeout), (None, None));

        assert_eq!(remote(&ws, "local", &no_env), Err(Unavailable::Stdio));
        assert_eq!(remote(&ws, "off", &no_env), Err(Unavailable::Disabled));
        assert_eq!(remote(&ws, "nourl", &no_env), Err(Unavailable::NoUrl));
        assert_eq!(remote(&ws, "missing", &no_env), Err(Unavailable::NotFound));
    }

    // spec: DMN-350
    #[test]
    fn only_mcp_commands_that_would_write_the_user_config_are_caught() {
        let (_root, ws) = workspace();
        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{"docs":{"type":"http","url":"https://docs.example/mcp"}}}"#,
        );
        for text in [
            "/mcp add gh --scope user --url https://gh.example/mcp",
            "/mcp remove gh --scope user",
            "/mcp smithery-search github --scope user",
            "/mcp disable imported",
            "/mcp enable imported",
        ] {
            assert!(writes_user_config(&ws, text), "{text}");
        }
        for text in [
            "/mcp add gh --url https://gh.example/mcp",
            "/mcp add fs --scope project -- npx fs --scope user",
            "/mcp disable docs",
            "/mcp enable",
            "/mcp test docs",
            "/mcp reauth docs",
            "/mcp",
            "please run /mcp add gh --scope user",
        ] {
            assert!(!writes_user_config(&ws, text), "{text}");
        }
    }

    // spec: DMN-191
    #[test]
    fn omp_test_replies_become_checks() {
        assert_eq!(
            parse_check(
                "good",
                "Server \"good\" connected (2 tools).\n  - ping\n  - pong"
            ),
            Some(Check::Connected(2))
        );
        assert_eq!(
            parse_check(
                "broken",
                "Connection to \"broken\" failed: ENOENT: no such file or directory, posix_spawn '/x'"
            ),
            Some(Check::Failed(
                "ENOENT: no such file or directory, posix_spawn '/x'".into()
            ))
        );
        assert_eq!(
            parse_check("good", "Connection to \"other\" failed: nope"),
            None
        );
        assert_eq!(
            parse_check(
                "gone",
                "Server \"gone\" not found. Run /mcp list to see configured servers."
            ),
            Some(Check::NotFound)
        );
    }

    // spec: DMN-201
    #[test]
    fn the_fingerprint_changes_with_the_servers_omp_reads_only() {
        let (_root, ws) = workspace();
        let empty = fingerprint(&ws);
        write(&ws.join(".omp/mcp.json"), r#"{"mcpServers":{}}"#);
        assert_eq!(fingerprint(&ws), empty);

        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{"fs":{"command":"fs"}}}"#,
        );
        let project = fingerprint(&ws);
        assert_ne!(project, empty);
        write(
            &ws.join(".omp/mcp.json"),
            r#"{"mcpServers":{"fs":{"command":"fs","args":["--ro"]}}}"#,
        );
        let changed = fingerprint(&ws);
        assert_ne!(changed, project);

        // Only the server sections count.
        write(&ws.join(".claude/.mcp.json"), r#"{"other":1}"#);
        assert_eq!(fingerprint(&ws), changed);
        write(
            &ws.join(".claude/.mcp.json"),
            r#"{"other":2,"mcpServers":{"gh":{"type":"http","url":"https://gh.example/mcp"}}}"#,
        );
        assert_ne!(fingerprint(&ws), changed);
        let claude = fingerprint(&ws);

        // Codex's servers count; files omp no longer reads do not.
        write(&ws.join(".codex/config.toml"), "model = \"o3\"\n");
        assert_eq!(fingerprint(&ws), claude);
        write(
            &ws.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"cur":{"command":"c"}}}"#,
        );
        assert_eq!(fingerprint(&ws), claude);
        write(
            &ws.join(".codex/config.toml"),
            "model = \"o3\"\n[mcp_servers.fs]\ncommand = \"fs\"\n",
        );
        assert_ne!(fingerprint(&ws), claude);
    }

    // spec: DMN-202, DMN-228
    #[test]
    fn reauthorized_and_added_servers_want_a_restart_with_their_reason() {
        assert_eq!(
            restart_reason(
                "✓ Reauthorized \"gh\" (user config). Credentials apply on the next connection; restart the session \
                 if the server stays disconnected."
            ),
            Some(RestartReason::McpReauth)
        );
        assert_eq!(
            restart_reason("Added MCP server \"fs\" (project)."),
            Some(RestartReason::McpConfig)
        );
        assert_eq!(
            restart_reason("✓ Reauthorized \"gh\" (user config). Server reconnected."),
            None
        );
        assert_eq!(
            restart_reason("Reauthorization cancelled for \"gh\"."),
            None
        );
        assert_eq!(restart_reason("Server \"gh\" connected (2 tools)."), None);
    }
}
