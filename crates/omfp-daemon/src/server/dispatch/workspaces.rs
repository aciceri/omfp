//! `workspaces.*`: workspace folders and their files.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;

use omfp_protocol::{Call, CreateWorkspaceParams, CreatedBy, ErrorBody};

use super::{Reply, empty, ok, on_workspaces};
use crate::server::auth::Principal;
use crate::server::convert::{blocking, internal};
use crate::server::services::Services;
use crate::workspaces::{NewWorkspace, named_files};

/// Creates a workspace as `workspaces.create` does; `fallback_name` names it when the params do not.
pub(super) async fn create_workspace(
    services: &Services,
    params: CreateWorkspaceParams,
    fallback_name: Option<String>,
    created_by: CreatedBy,
    client: String,
) -> Result<String, ErrorBody> {
    let workspaces = Arc::clone(&services.workspaces);
    let store = Arc::clone(&services.store);
    let new = NewWorkspace {
        name: params.name,
        fallback_name,
        link: params.link.map(PathBuf::from),
        created_by,
    };
    let id = blocking(move || {
        let view = workspaces.create(new)?;
        store.set_created_client(&view.workspace.id, &client)?;
        Ok(view.workspace.id)
    })
    .await?;
    services.refresh_index_quietly().await;
    Ok(id)
}

pub(super) async fn workspaces(services: &Services, principal: &Principal, call: Call) -> Reply {
    let id = match call {
        Call::WorkspacesCreate(params) => {
            let client = principal.client().to_owned();
            create_workspace(services, params, None, principal.created_by(), client).await?
        }
        Call::WorkspacesUpdate(params) => {
            let id = params.workspace_id.clone();
            on_workspaces(services, move |all| {
                all.rename(&params.workspace_id, &params.name)
            })
            .await?;
            id
        }
        Call::WorkspacesRemove(params) => {
            let id = params.workspace_id;
            let checked = id.clone();
            on_workspaces(services, move |all| all.check_removal(&checked)).await?;
            // Declared jobs, jobs and PTYs die before the workspace folder is deleted (DMN-329, DMN-081, TRM-104);
            // the runs and job state go with the workspace's row.
            services.declared.remove_workspace(&id).await;
            services.jobs.kill_workspace(&id).await;
            services.terminals.kill_workspace(&id);
            let removed = id.clone();
            on_workspaces(services, move |all| all.remove(&removed)).await?;
            services.jobs.forget_workspace(&id);
            services.terminals.forget_workspace(&id);
            services.refresh_index_quietly().await;
            return empty();
        }
        Call::WorkspacesRescan(params) => params.workspace_id,
        Call::WorkspacesReadFile(params) => {
            return ok(&on_workspaces(services, move |all| {
                all.read_file_checked(
                    &params.workspace_id,
                    &params.path,
                    params.known_hash.as_deref(),
                    params.known_head_hash.as_deref(),
                )
            })
            .await?);
        }
        Call::WorkspacesFindFile(params) => {
            let mentioned = match &params.thread_id {
                Some(thread_id) => services
                    .supervisor
                    .thread_log(thread_id)
                    .await?
                    .with_state(named_files),
                None => BTreeSet::new(),
            };
            return ok(&on_workspaces(services, move |all| {
                all.find_file(
                    &params.workspace_id,
                    &params.query,
                    &mentioned,
                    params.fuzzy,
                )
            })
            .await?);
        }
        Call::WorkspacesWriteFile(params) => {
            return ok(&on_workspaces(services, move |all| {
                all.write_file(
                    &params.workspace_id,
                    &params.path,
                    &params.content,
                    params.expected_hash.as_deref(),
                )
            })
            .await?);
        }
        _ => return Err(internal("not a workspace method")),
    };
    // Every workspace method rescans (DMN-023); a change reaches the index and the live threads' roots.
    services.rescan(&id).await?;
    ok(&services.workspace_summary(&id).await?)
}
