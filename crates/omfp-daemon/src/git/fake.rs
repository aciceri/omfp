//! In-memory [`Git`] for component tests (L1). Repositories are real directories registered with [`FakeGit::init`];
//! the files of `HEAD` ([`FakeGit::commit_file`]) and the ignored paths ([`FakeGit::ignore`]) are simulated.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::{Git, GitError, Result};

#[derive(Debug, Default)]
struct FakeRepo {
    /// The files of `HEAD`, by path relative to the root.
    committed: BTreeMap<PathBuf, Vec<u8>>,
    /// Paths relative to the root that `list_files` leaves out, like a `.gitignore` would.
    ignored: BTreeSet<PathBuf>,
}

#[derive(Debug, Default)]
struct State {
    repos: BTreeMap<PathBuf, FakeRepo>,
}

impl State {
    /// The root of the innermost repository holding `dir`. Symlinks in `dir` are resolved, like git does.
    fn locate(&self, dir: &Path) -> Option<&PathBuf> {
        let dir = canonical(dir);
        self.repos
            .keys()
            .filter(|root| dir.starts_with(root))
            .max_by_key(|root| root.components().count())
    }
}

#[derive(Debug, Default)]
pub struct FakeGit {
    state: Mutex<State>,
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}

impl FakeGit {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Makes `root` (an existing directory) a repository, as `git init` does.
    pub fn init(&self, root: &Path) {
        self.state()
            .repos
            .insert(canonical(root), FakeRepo::default());
    }

    /// Records `contents` as the file `path` (relative to `root`) at `HEAD` of the repository at `root`; the working
    /// tree is not touched.
    pub fn commit_file(&self, root: &Path, path: &str, contents: &[u8]) {
        if let Some(repo) = self.state().repos.get_mut(&canonical(root)) {
            repo.committed
                .insert(PathBuf::from(path), contents.to_vec());
        }
    }

    /// Makes `list_files` leave out `path` (relative to `root`; a folder hides everything below it), as an entry of
    /// `.gitignore` would.
    pub fn ignore(&self, root: &Path, path: &str) {
        if let Some(repo) = self.state().repos.get_mut(&canonical(root)) {
            repo.ignored.insert(PathBuf::from(path));
        }
    }
}

impl Git for FakeGit {
    fn toplevel(&self, dir: &Path) -> Result<Option<PathBuf>> {
        Ok(self.state().locate(dir).cloned())
    }

    fn show_head(&self, dir: &Path, path: &str) -> Result<Option<Vec<u8>>> {
        let state = self.state();
        let root = state
            .locate(dir)
            .ok_or_else(|| GitError::NotARepository(dir.to_owned()))?;
        let inside = canonical(dir)
            .strip_prefix(root)
            .map_or_default(Path::to_owned);
        Ok(state.repos[root].committed.get(&inside.join(path)).cloned())
    }

    fn list_files(&self, dir: &Path) -> Result<Vec<String>> {
        let state = self.state();
        let checkout = state
            .locate(dir)
            .ok_or_else(|| GitError::NotARepository(dir.to_owned()))?
            .clone();
        let ignored = &state.repos[&checkout].ignored;
        // Other repositories inside this checkout are theirs, as git sees them.
        let others: BTreeSet<&PathBuf> = state
            .repos
            .keys()
            .filter(|other| **other != checkout)
            .collect();
        let start = canonical(dir);
        let mut files = Vec::new();
        let mut pending = vec![start.clone()];
        while let Some(folder) = pending.pop() {
            for entry in std::fs::read_dir(&folder)? {
                let path = entry?.path();
                let inside = path.strip_prefix(&checkout).unwrap_or(&path);
                if path.file_name().is_some_and(|name| name == ".git")
                    || ignored.iter().any(|hidden| inside.starts_with(hidden))
                    || others.contains(&canonical(&path))
                {
                    continue;
                }
                if path.is_dir() {
                    pending.push(path);
                } else if let Ok(relative) = path.strip_prefix(&start) {
                    files.push(relative.to_string_lossy().into_owned());
                }
            }
        }
        files.sort_unstable();
        Ok(files)
    }
}
