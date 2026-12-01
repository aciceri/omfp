//! Workspace folders (02-daemon, "Workspaces"): creating and removing workspaces, listing their top-level folders
//! (DMN-022), the cheap check that polls watched workspaces (DMN-023), and reading and writing their files (`files`,
//! DMN-089, DMN-090) and finding them by a partial name (`find`, DMN-092). A workspace is a folder (D-11): which of
//! its folders are repositories, worktrees or links is the user's and the agent's business, never the daemon's.
//!
//! Calls are blocking; the server layer runs them on blocking tasks.

mod files;
mod find;
mod fingerprint;
mod scan;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

pub use files::{IMAGE_CAP, TEXT_CAP, image_mime};
pub use find::{MAX_CANDIDATES, named_files};
pub use fingerprint::{Fingerprint, fingerprint};
pub use scan::{Folder, is_git_root, root_paths, scan};

use omfp_protocol::CreatedBy;

use crate::git::{Git, GitError};
use crate::names::{is_entry_name, slugify, unique};
use crate::store::{Store, StoreError, Workspace, new_id, now_ms};

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error("{} is not a directory", .0.display())]
    NotADirectory(PathBuf),
    #[error("{0:?} is not a valid entry name (one visible path component)")]
    InvalidName(String),
    #[error("workspace {0} still has threads; delete them first")]
    HasThreads(String),
    #[error("{0:?} is outside the workspace folder")]
    OutsideFolder(String),
    /// An absolute path outside the workspace folder given to a write: such files are read-only (DMN-313).
    #[error("{0:?} is outside the workspace folder: it can be read, not written")]
    ReadOnly(String),
    /// A file the daemon's user may not read (DMN-315).
    #[error("{0:?} cannot be read: permission denied")]
    Unreadable(String),
    #[error("{0:?} is a directory")]
    IsADirectory(String),
    #[error("no file {0:?} in the workspace")]
    NoSuchFile(String),
    #[error("the folder of {0:?} does not exist (folders are not created)")]
    NoSuchFolder(String),
    /// The file is not the one the change was based on (DMN-090).
    #[error("{0}")]
    FileChanged(String),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T, E = WorkspaceError> = std::result::Result<T, E>;

/// Parameters of [`Workspaces::create`] (DMN-020).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewWorkspace {
    /// Exact name; taken names are refused.
    pub name: Option<String>,
    /// Name used when `name` is absent, made unique (default: the folder name of `link`, else `workspace`).
    pub fallback_name: Option<String>,
    /// An existing directory to link into the new folder, by a symlink named after it.
    pub link: Option<PathBuf>,
    pub created_by: CreatedBy,
}

impl NewWorkspace {
    /// A new empty folder with every default.
    #[must_use]
    pub fn new() -> Self {
        Self {
            name: None,
            fallback_name: None,
            link: None,
            created_by: CreatedBy::User,
        }
    }
}

impl Default for NewWorkspace {
    fn default() -> Self {
        Self::new()
    }
}

/// A workspace with its top-level folders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceView {
    pub workspace: Workspace,
    pub folders: Vec<Folder>,
}

/// Workspace folders and the folders in them.
#[derive(Debug)]
pub struct Workspaces {
    store: Arc<Store>,
    git: Arc<dyn Git>,
    /// Where workspace folders are made (`--workspaces-root`).
    root: PathBuf,
    /// The last scan of each workspace (DMN-023).
    scans: Mutex<HashMap<String, Vec<Folder>>>,
    /// Workspaces with threads being deleted, by how many (DMN-039): those threads have no record any more while
    /// their omp may still be starting in the folder, so the workspace cannot be removed yet (DMN-028).
    deleting: Mutex<HashMap<String, usize>>,
    /// How many times [`Self::rescan`] listed a folder, for the polling tests (DMN-023).
    #[cfg(test)]
    rescans: std::sync::atomic::AtomicUsize,
}

/// Holds off the removal of a workspace while one of its threads is deleted ([`Workspaces::hold_removal`]).
#[derive(Debug)]
pub struct RemovalHold<'a> {
    workspaces: &'a Workspaces,
    id: String,
}

impl Drop for RemovalHold<'_> {
    fn drop(&mut self) {
        let mut deleting = self
            .workspaces
            .deleting
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = deleting.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                deleting.remove(&self.id);
            }
        }
    }
}

impl Workspaces {
    #[must_use]
    pub fn new(store: Arc<Store>, git: Arc<dyn Git>, root: PathBuf) -> Self {
        Self {
            store,
            git,
            root,
            scans: Mutex::new(HashMap::new()),
            deleting: Mutex::new(HashMap::new()),
            #[cfg(test)]
            rescans: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    // Workspaces

    pub fn get(&self, id: &str) -> Result<Workspace> {
        Ok(self.store.workspace(id)?)
    }

    pub fn list(&self) -> Result<Vec<Workspace>> {
        Ok(self.store.workspaces()?)
    }

    /// Creates a workspace: always a new folder `<root>/<slug>` (DMN-020) holding the default `.omfp/views.json`
    /// (DMN-088). With `link`, that directory is checked first (nothing is created unless it exists), then linked
    /// into the folder by a symlink named after it; the name then defaults to its folder name.
    pub fn create(&self, new: NewWorkspace) -> Result<WorkspaceView> {
        self.store.check_provenance(&new.created_by)?;
        let target = new.link.as_deref().map(existing_dir).transpose()?;
        let name = if let Some(name) = new.name {
            let name = name.trim();
            if name.is_empty() {
                return Err(WorkspaceError::InvalidName(name.to_owned()));
            }
            if self.store.workspace_name_taken(name)? {
                return Err(
                    StoreError::Conflict(format!("a workspace is already named {name:?}")).into(),
                );
            }
            name.to_owned()
        } else {
            let base = new
                .fallback_name
                .or_else(|| target.as_deref().map(dir_name))
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| "workspace".to_owned());
            unique(base.trim(), " ", |name| {
                self.store.workspace_name_taken(name)
            })?
        };
        let ws = Workspace {
            id: new_id(),
            path: self.new_folder(&name)?,
            name,
            created_by: new.created_by,
            created_at: now_ms(),
        };
        let filled = || -> Result<()> {
            if let Some(target) = &target {
                let entry = free_entry(&ws.path, &dir_name(target))?;
                std::os::unix::fs::symlink(target, ws.path.join(entry))?;
            }
            crate::widgets::write_default_manifest(&ws.path)?;
            Ok(self.store.insert_workspace(&ws)?)
        };
        if let Err(error) = filled() {
            // The folder is new and holds at most the link (never followed) and `.omfp/views.json`.
            let _ = std::fs::remove_dir_all(&ws.path);
            return Err(error);
        }
        self.view(ws)
    }

    /// Makes `<root>/<slug of name>` (or `-2`, `-3`, … when taken) and returns its canonical path.
    fn new_folder(&self, name: &str) -> Result<PathBuf> {
        std::fs::create_dir_all(&self.root)?;
        let root = std::fs::canonicalize(&self.root)?;
        let slug = unique(&slugify(name), "-", |slug| {
            Ok::<_, WorkspaceError>(std::fs::symlink_metadata(root.join(slug)).is_ok())
        })?;
        let path = root.join(slug);
        std::fs::create_dir(&path)?;
        Ok(path)
    }

    /// Renames a workspace; the folder stays where it is.
    pub fn rename(&self, id: &str, name: &str) -> Result<WorkspaceView> {
        let name = name.trim();
        if name.is_empty() {
            return Err(WorkspaceError::InvalidName(name.to_owned()));
        }
        self.store.rename_workspace(id, name)?;
        let ws = self.get(id)?;
        self.view(ws)
    }

    /// Whether [`Self::remove`] would go ahead (DMN-028): no thread left in the workspace and none being deleted
    /// (DMN-039).
    pub fn check_removal(&self, id: &str) -> Result<()> {
        self.checked_removal(id).map(drop)
    }

    /// Holds off the removal of workspace `id` while one of its threads is deleted (DMN-039), until the returned
    /// hold drops. Take it before deleting the thread's records: the removal checks the records first, then the holds.
    #[must_use]
    pub fn hold_removal(&self, id: &str) -> RemovalHold<'_> {
        *self
            .deleting
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(id.to_owned())
            .or_default() += 1;
        RemovalHold {
            workspaces: self,
            id: id.to_owned(),
        }
    }

    /// The workspace, once the removal checks passed.
    fn checked_removal(&self, id: &str) -> Result<Workspace> {
        let ws = self.get(id)?;
        // Records before holds: a deletion holds the workspace before it deletes its thread's records.
        if !self.store.workspace_thread_ids(id)?.is_empty()
            || self
                .deleting
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains_key(id)
        {
            return Err(WorkspaceError::HasThreads(ws.id));
        }
        Ok(ws)
    }

    /// Removes a workspace without threads (DMN-028, see [`Self::check_removal`]) and deletes its folder with
    /// everything in it. Nothing outside the folder is deleted: symlinks are removed, never followed, so a linked
    /// folder keeps its files.
    pub fn remove(&self, id: &str) -> Result<()> {
        let ws = self.checked_removal(id)?;
        if std::fs::symlink_metadata(&ws.path).is_ok_and(|meta| meta.is_dir()) {
            std::fs::remove_dir_all(&ws.path)?;
        }
        self.store.delete_workspace(&ws.id)?;
        self.scans
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&ws.id);
        Ok(())
    }

    /// Lists the folder's top-level folders again (DMN-022, DMN-023); `changed` tells whether they differ from the
    /// last scan.
    pub fn rescan(&self, id: &str) -> Result<(WorkspaceView, bool)> {
        let ws = self.get(id)?;
        let folders = if ws.path.is_dir() {
            scan(&ws.path)?
        } else {
            Vec::new()
        };
        #[cfg(test)]
        self.rescans
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let previous = self
            .scans
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(ws.id.clone(), folders.clone());
        let changed = previous.as_ref() != Some(&folders);
        Ok((
            WorkspaceView {
                workspace: ws,
                folders,
            },
            changed,
        ))
    }

    /// How many times [`Self::rescan`] listed a folder so far.
    #[cfg(test)]
    pub(crate) fn rescans(&self) -> usize {
        self.rescans.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// The top-level folders the last scan found; scans when there was none.
    pub fn folders(&self, id: &str) -> Result<Vec<Folder>> {
        let cached = self
            .scans
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(id)
            .cloned();
        match cached {
            Some(folders) => Ok(folders),
            None => Ok(self.rescan(id)?.0.folders),
        }
    }

    fn view(&self, ws: Workspace) -> Result<WorkspaceView> {
        let id = ws.id.clone();
        let (mut view, _) = self.rescan(&id)?;
        view.workspace = ws;
        Ok(view)
    }
}

/// The first free variant of `default` as an entry name of `folder` (`folder` when `default` is not a valid name).
fn free_entry(folder: &Path, default: &str) -> Result<String> {
    let base = if is_entry_name(default) {
        default
    } else {
        "folder"
    };
    unique(base, "-", |entry| {
        Ok::<_, WorkspaceError>(std::fs::symlink_metadata(folder.join(entry)).is_ok())
    })
}

/// The canonical path of the directory `path`.
fn existing_dir(path: &Path) -> Result<PathBuf> {
    match std::fs::canonicalize(path) {
        Ok(path) if path.is_dir() => Ok(path),
        _ => Err(WorkspaceError::NotADirectory(path.to_owned())),
    }
}

fn dir_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || "folder".to_owned(),
        |name| name.to_string_lossy().into_owned(),
    )
}
