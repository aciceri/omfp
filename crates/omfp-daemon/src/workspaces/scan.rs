//! The top-level folders of a workspace folder (DMN-022): its visible directory entries, symlinks to directories
//! included. Hidden entries (`.omfp`, `.omp`, `.git`, …), files and dangling links are skipped; nothing deeper is
//! looked at, and nothing tells repositories apart: a workspace is a folder (D-11).

use std::path::{Path, PathBuf};

/// A top-level folder of a workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder {
    /// Entry name.
    pub name: String,
    /// Path inside the workspace (never a symlink's target).
    pub path: PathBuf,
    /// For a symlink: its target, as written in the link.
    pub target: Option<PathBuf>,
}

/// The top-level folders of `folder`, by name.
pub fn scan(folder: &Path) -> std::io::Result<Vec<Folder>> {
    let mut found: Vec<Folder> = std::fs::read_dir(folder)?
        .filter_map(std::result::Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            let path = entry.path();
            // `is_dir` follows symlinks: links to files and dangling links are skipped.
            if name.starts_with('.') || !path.is_dir() {
                return None;
            }
            let target = std::fs::read_link(&path).ok();
            Some(Folder { name, path, target })
        })
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(found)
}

/// Whether `dir` is the root of a git working tree: it holds `.git`, a directory or the file of a linked worktree.
/// Only a file check, never a git call.
#[must_use]
pub fn is_git_root(dir: &Path) -> bool {
    dir.join(".git").exists()
}

/// The `--add-dir` roots of a workspace (DMN-029): every top-level folder, by its path inside the workspace, so omp
/// loads each one's `AGENTS.md`; when the workspace folder is itself a git working tree, its folders are that
/// repository's own and only those holding a working tree of their own are roots.
#[must_use]
pub fn root_paths(folder: &Path, folders: &[Folder]) -> Vec<PathBuf> {
    let own_repository = is_git_root(folder);
    folders
        .iter()
        .filter(|entry| !own_repository || is_git_root(&entry.path))
        .map(|entry| entry.path.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // spec: DMN-022
    #[test]
    fn the_folders_are_the_visible_directories_and_links_to_directories_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir_all(ws.join("notes/deeper")).unwrap();
        std::fs::create_dir_all(ws.join("api/.git")).unwrap();
        std::fs::create_dir_all(ws.join(".omfp")).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(ws.join("README.md"), "hi").unwrap();
        std::os::unix::fs::symlink(&elsewhere, ws.join("lib")).unwrap();
        std::os::unix::fs::symlink(ws.join("README.md"), ws.join("readme")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("missing"), ws.join("gone")).unwrap();

        let folders = scan(&ws).unwrap();

        assert_eq!(
            folders,
            [
                Folder {
                    name: "api".to_owned(),
                    path: ws.join("api"),
                    target: None,
                },
                Folder {
                    name: "lib".to_owned(),
                    path: ws.join("lib"),
                    target: Some(elsewhere),
                },
                Folder {
                    name: "notes".to_owned(),
                    path: ws.join("notes"),
                    target: None,
                },
            ]
        );
    }

    // spec: DMN-029
    #[test]
    fn every_folder_is_a_root_unless_the_workspace_folder_is_a_repository_itself() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("api/.git")).unwrap();
        std::fs::create_dir_all(ws.join("notes")).unwrap();
        let folders = scan(ws).unwrap();
        assert_eq!(root_paths(ws, &folders), [ws.join("api"), ws.join("notes")]);

        std::fs::write(ws.join(".git"), "gitdir: /elsewhere/.git/worktrees/ws\n").unwrap();
        assert!(is_git_root(ws));
        assert_eq!(root_paths(ws, &folders), [ws.join("api")]);
    }
}
