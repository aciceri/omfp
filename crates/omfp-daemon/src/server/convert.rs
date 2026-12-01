//! Conversions between the daemon's records and the protocol's DTOs and errors (PRT-011).

use std::collections::HashMap;

use omfp_protocol::{
    CreatedBy, ErrorBody, ErrorCode, ForkOrigin, JobCounts, Provenance, ThreadSummary, Workspace,
    WorkspaceFolder,
};
use serde_json::json;

use crate::git::GitError;
use crate::store::{self, StoreError};
use crate::supervisor::{SupervisorError, ThreadStatus};
use crate::threads::ThreadError;
use crate::workspaces::{Folder, WorkspaceError};

pub(crate) fn bad_request(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::BadRequest, message)
}

pub(crate) fn internal(error: impl std::fmt::Display) -> ErrorBody {
    ErrorBody::new(ErrorCode::Internal, error.to_string())
}

pub(crate) fn not_found(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::NotFound, message)
}

pub(crate) fn conflict(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::Conflict, message)
}

/// Runs blocking work (the store, the file system) off the async workers; a panicked task is an internal error.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ErrorBody> + Send + 'static,
) -> Result<T, ErrorBody> {
    tokio::task::spawn_blocking(work).await.map_err(internal)?
}

impl From<StoreError> for ErrorBody {
    fn from(error: StoreError) -> Self {
        let message = error.to_string();
        let code = match error {
            StoreError::NotFound { .. } => ErrorCode::NotFound,
            StoreError::Conflict(_) => ErrorCode::Conflict,
            StoreError::InvalidPath(_) => ErrorCode::BadRequest,
            StoreError::UnknownSchemaVersion { .. }
            | StoreError::Json(_)
            | StoreError::Migration(_)
            | StoreError::Sqlite(_) => ErrorCode::Internal,
        };
        ErrorBody::new(code, message)
    }
}

/// The protocol error of a failed `mcp.tools` or `mcp.call` (DMN-354): `not_found` for an unknown server,
/// `bad_request` for one the daemon cannot call or a JSON-RPC error of the server (its code in `details.mcpCode`),
/// `unauthorized` when the server refused omp's login (`details.reauth` the command that renews it), `internal` for
/// transport failures, timeouts and a refresh that failed.
impl From<crate::mcp_client::McpError> for ErrorBody {
    fn from(error: crate::mcp_client::McpError) -> Self {
        use crate::mcp_client::McpError;
        let message = error.to_string();
        match error {
            McpError::NotFound(_) => ErrorBody::new(ErrorCode::NotFound, message),
            McpError::Disabled(_) | McpError::Stdio(_) | McpError::NoUrl(_) => {
                ErrorBody::new(ErrorCode::BadRequest, message)
            }
            McpError::Rpc { code, .. } => ErrorBody::new(ErrorCode::BadRequest, message)
                .with_details(json!({ "mcpCode": code })),
            McpError::Unauthorized { server, status } => {
                ErrorBody::new(ErrorCode::Unauthorized, message).with_details(
                    json!({ "status": status, "reauth": format!("/mcp reauth {server}") }),
                )
            }
            McpError::Transport { .. } | McpError::Timeout { .. } | McpError::Login { .. } => {
                ErrorBody::new(ErrorCode::Internal, message)
            }
        }
    }
}

impl From<ThreadError> for ErrorBody {
    fn from(error: ThreadError) -> Self {
        match error {
            ThreadError::Store(error) => error.into(),
            ThreadError::Io(_) => internal(error),
        }
    }
}

impl From<WorkspaceError> for ErrorBody {
    fn from(error: WorkspaceError) -> Self {
        let error = match error {
            WorkspaceError::Store(error) => return error.into(),
            other => other,
        };
        let code = match &error {
            WorkspaceError::NotADirectory(_)
            | WorkspaceError::InvalidName(_)
            | WorkspaceError::OutsideFolder(_)
            | WorkspaceError::ReadOnly(_)
            | WorkspaceError::Unreadable(_)
            | WorkspaceError::IsADirectory(_)
            | WorkspaceError::Git(GitError::NotARepository(_)) => ErrorCode::BadRequest,
            WorkspaceError::NoSuchFile(_) | WorkspaceError::NoSuchFolder(_) => ErrorCode::NotFound,
            WorkspaceError::HasThreads(_) | WorkspaceError::FileChanged(_) => ErrorCode::Conflict,
            WorkspaceError::Git(_) => ErrorCode::GitError,
            WorkspaceError::Store(_) | WorkspaceError::Io(_) => ErrorCode::Internal,
        };
        ErrorBody::new(code, error.to_string())
    }
}

impl From<SupervisorError> for ErrorBody {
    fn from(error: SupervisorError) -> Self {
        let error = match error {
            SupervisorError::Thread(error) => return error.into(),
            SupervisorError::Workspace(error) => return error.into(),
            other => other,
        };
        let code = match &error {
            SupervisorError::Thread(_)
            | SupervisorError::Workspace(_)
            | SupervisorError::ShuttingDown
            | SupervisorError::Internal(_) => ErrorCode::Internal,
            SupervisorError::LimitReached(_) => ErrorCode::LimitReached,
            SupervisorError::SessionLeased { .. } | SupervisorError::ProcessGone(_) => {
                ErrorCode::ThreadFailed
            }
            // omp's own words on why it would not start (DMN-212).
            SupervisorError::Start { stderr_tail, .. } => {
                let details = serde_json::json!({ "stderrTail": stderr_tail });
                return ErrorBody::new(ErrorCode::ThreadFailed, error.to_string())
                    .with_details(details);
            }
            SupervisorError::Omp { code, .. } => {
                let mut body = ErrorBody::new(ErrorCode::OmpError, error.to_string());
                if let Some(code) = code {
                    body = body.with_omp_code(code.clone());
                }
                return body;
            }
            SupervisorError::AlreadyResolved(_) | SupervisorError::CardNotWaiting(_) => {
                ErrorCode::AlreadyResolved
            }
            SupervisorError::StandaloneStore(_) => ErrorCode::OmpError,
            SupervisorError::InvalidResponse(_)
            | SupervisorError::EmptyOffer
            | SupervisorError::UserMcpConfig => ErrorCode::BadRequest,
            SupervisorError::LiveActive { .. }
            | SupervisorError::NoLiveSession
            | SupervisorError::Busy
            | SupervisorError::BusyMove
            | SupervisorError::NotInterrupted
            | SupervisorError::LoginRunning => ErrorCode::Conflict,
            SupervisorError::Live { omp, .. } => {
                // omp's own refusal of a second session (DMN-104): the same conflict the daemon reports itself.
                let code = if omp.contains("A live session is already active") {
                    ErrorCode::Conflict
                } else {
                    ErrorCode::OmpError
                };
                let mut body = ErrorBody::new(code, error.to_string());
                body.details = Some(serde_json::json!({ "ompError": omp }));
                return body;
            }
        };
        ErrorBody::new(code, error.to_string())
    }
}

fn provenance(created_by: &CreatedBy, client: Option<&String>) -> Provenance {
    Provenance {
        created_by: created_by.clone(),
        client: client.cloned(),
    }
}

/// The protocol's workspace: the record, its top-level folders (DMN-022), its threads (DMN-027), its place in the
/// column (DMN-284) and the counts of its declared jobs (PRT-210).
pub(crate) fn workspace(
    ws: &store::Workspace,
    folders: &[Folder],
    thread_ids: Vec<String>,
    clients: &HashMap<String, String>,
    position: u32,
    jobs: Option<JobCounts>,
) -> Workspace {
    let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
    Workspace {
        id: ws.id.clone(),
        name: ws.name.clone(),
        path: text(&ws.path),
        folders: folders
            .iter()
            .map(|folder| WorkspaceFolder {
                name: folder.name.clone(),
                path: text(&folder.path),
                target: folder.target.as_deref().map(text),
            })
            .collect(),
        thread_ids,
        provenance: provenance(&ws.created_by, clients.get(&ws.id)),
        created_at: ws.created_at,
        position,
        jobs,
    }
}

/// The protocol's thread summary, with its place among the threads of its workspace (DMN-284) and when a daemon stop
/// interrupted its turn (`interrupted`, by thread id, DMN-371).
pub(crate) fn thread_summary(
    thread: &store::Thread,
    status: ThreadStatus,
    clients: &HashMap<String, String>,
    forks: &HashMap<String, store::ThreadFork>,
    interrupted: &HashMap<String, i64>,
    updated_at: i64,
    position: u32,
) -> ThreadSummary {
    ThreadSummary {
        id: thread.id.clone(),
        title: thread.title.clone(),
        title_source: thread.title_source,
        workspace_id: thread.workspace_id.clone(),
        process: status.process,
        settled: status.settled,
        needs_attention: status.needs_attention,
        restart_pending: status.restart_pending,
        interrupted_at: interrupted.get(&thread.id).copied(),
        provenance: provenance(&thread.created_by, clients.get(&thread.id)),
        created_at: thread.created_at,
        updated_at,
        archived_at: thread.archived_at,
        position,
        forked_from: forks.get(&thread.id).map(|fork| ForkOrigin {
            thread_id: fork.source_thread_id.clone(),
            title: fork.source_title.clone(),
            entry_id: fork.entry_id.clone(),
            message: fork.message.clone(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // spec: DMN-071
    #[test]
    fn omp_errors_keep_omps_code() {
        let body = ErrorBody::from(SupervisorError::Omp {
            command: "navigate_tree".into(),
            message: "no such entry".into(),
            code: Some("entry_not_found".into()),
        });

        assert_eq!(body.code, ErrorCode::OmpError);
        assert_eq!(body.omp_code.as_deref(), Some("entry_not_found"));
    }
}
