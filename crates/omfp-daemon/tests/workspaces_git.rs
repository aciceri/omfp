//! L2: `GitCli` and the workspace service against real git repositories in temp dirs: the questions the file
//! features ask git, finding files in a real clone and a real linked worktree, and removing a workspace holding them.

use std::collections::BTreeSet;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use omfp_daemon::git::{Git, GitCli};
use omfp_daemon::store::Store;
use omfp_daemon::workspaces::{Folder, NewWorkspace, WorkspaceView, Workspaces};
use omfp_protocol::FileMatch;
use omfp_testkit::TempRepo;
use tempfile::TempDir;

struct Env {
    /// Canonical path of a temp dir holding `workspaces/` and the database.
    base: PathBuf,
    _dir: TempDir,
    repo: TempRepo,
    /// Canonical path of `repo`.
    root: PathBuf,
    git: GitCli,
    workspaces: Workspaces,
}

fn env() -> Env {
    let dir = TempDir::new().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let store = Arc::new(Store::open(&base.join("omfp.db")).unwrap());
    let repo = TempRepo::new().unwrap();
    let root = repo.path().canonicalize().unwrap();
    Env {
        workspaces: Workspaces::new(store, Arc::new(GitCli::default()), base.join("workspaces")),
        base,
        _dir: dir,
        repo,
        root,
        git: GitCli::default(),
    }
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap()
}

impl Env {
    /// Runs git with the test identity in `dir`.
    fn git_in(&self, dir: &Path, args: &[&str]) -> String {
        let mut full = vec!["-C", text(dir)];
        full.extend(args);
        self.repo.git(&full).unwrap()
    }

    fn create(&self, name: &str) -> WorkspaceView {
        self.workspaces
            .create(NewWorkspace {
                name: Some(name.into()),
                ..NewWorkspace::new()
            })
            .unwrap()
    }

    /// Adds a linked worktree of the repository at `path`, on the new branch `branch`.
    fn worktree_add(&self, path: &Path, branch: &str) {
        self.repo
            .git(&["worktree", "add", "--quiet", "-b", branch, text(path)])
            .unwrap();
    }

    /// The candidates `query` finds strictly in workspace `id`.
    fn found(&self, id: &str, query: &str) -> Vec<(String, Option<String>, FileMatch)> {
        self.workspaces
            .find_file(id, query, &BTreeSet::new(), false)
            .unwrap()
            .candidates
            .into_iter()
            .map(|candidate| (candidate.path, candidate.repo, candidate.matched))
            .collect()
    }
}

fn candidate(
    path: &str,
    repo: Option<&str>,
    matched: FileMatch,
) -> (String, Option<String>, FileMatch) {
    (path.into(), repo.map(Into::into), matched)
}

#[test]
fn git_cli_reports_toplevel_files_at_head_and_listed_files() {
    let env = env();
    let plain = TempDir::new().unwrap();
    env.repo
        .commit_file("src/lib.rs", "pub fn f() {}\n", "add lib")
        .unwrap();
    env.repo
        .commit_file(".gitignore", "*.log\n", "ignore logs")
        .unwrap();
    let wt = env.base.join("wt");
    env.worktree_add(&wt, "topic");

    // The top of the working tree holding a folder; a linked worktree is its own.
    assert_eq!(env.git.toplevel(plain.path()).unwrap(), None);
    assert_eq!(env.git.toplevel(&env.root).unwrap(), Some(env.root.clone()));
    assert_eq!(
        env.git.toplevel(&env.root.join("src")).unwrap(),
        Some(env.root.clone())
    );
    assert_eq!(env.git.toplevel(&wt).unwrap(), Some(wt.clone()));

    // A file at `HEAD`, relative to the folder asked, whatever the working tree holds now.
    std::fs::write(env.root.join("README.md"), "changed\n").unwrap();
    assert_eq!(
        env.git.show_head(&env.root, "README.md").unwrap(),
        Some(b"test repository\n".to_vec())
    );
    assert_eq!(
        env.git.show_head(&env.root.join("src"), "lib.rs").unwrap(),
        Some(b"pub fn f() {}\n".to_vec())
    );
    assert_eq!(
        env.git.show_head(&wt, "src/lib.rs").unwrap(),
        Some(b"pub fn f() {}\n".to_vec())
    );
    assert_eq!(env.git.show_head(&env.root, "missing.txt").unwrap(), None);
    assert_eq!(env.git.show_head(&env.root, "src").unwrap(), None);
    let empty = plain.path().join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    env.git_in(&empty, &["init", "--quiet", "--initial-branch=main"]);
    std::fs::write(empty.join("draft.txt"), "x\n").unwrap();
    assert_eq!(env.git.show_head(&empty, "draft.txt").unwrap(), None);

    // Tracked and untracked files, ignored ones and nested repositories left out.
    std::fs::write(env.root.join("new.txt"), "x\n").unwrap();
    std::fs::write(env.root.join("debug.log"), "x\n").unwrap();
    let nested = env.root.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    env.git_in(&nested, &["init", "--quiet"]);
    std::fs::write(nested.join("inner.txt"), "x\n").unwrap();
    assert_eq!(
        env.git.list_files(&env.root).unwrap(),
        [".gitignore", "README.md", "new.txt", "src/lib.rs"]
    );
    assert_eq!(
        env.git.list_files(&env.root.join("src")).unwrap(),
        ["lib.rs"]
    );
    assert_eq!(env.git.list_files(&empty).unwrap(), ["draft.txt"]);
    assert!(env.git.list_files(plain.path()).is_err());
}

// spec: DMN-020
#[test]
fn a_workspace_created_with_a_real_repository_or_a_plain_folder_links_it() {
    let env = env();
    let plain = env.base.join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    let view = env
        .workspaces
        .create(NewWorkspace {
            link: Some(env.repo.path().to_owned()),
            ..NewWorkspace::new()
        })
        .unwrap();
    let other = env
        .workspaces
        .create(NewWorkspace {
            link: Some(plain.clone()),
            ..NewWorkspace::new()
        })
        .unwrap();

    for (view, target) in [(&view, &env.root), (&other, &plain)] {
        let name = target.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(view.workspace.name, name);
        assert_eq!(
            view.workspace.path.parent(),
            Some(env.base.join("workspaces").as_path())
        );
        assert_eq!(
            view.folders,
            [Folder {
                path: view.workspace.path.join(&name),
                name,
                target: Some(target.clone()),
            }]
        );
    }
}

// spec: DMN-092
#[test]
fn files_are_found_in_a_real_clone_a_real_worktree_a_link_and_a_plain_folder() {
    let env = env();
    env.repo
        .commit_file("src/lib.rs", "pub fn f() {}\n", "add lib")
        .unwrap();
    env.repo
        .commit_file(".gitignore", "*.log\n", "ignore logs")
        .unwrap();
    let ws = env.create("find").workspace;
    let copy = ws.path.join("copy");
    env.repo
        .git(&["clone", "--quiet", text(&env.root), text(&copy)])
        .unwrap();
    env.worktree_add(&ws.path.join("wt"), "topic");
    symlink(&env.root, ws.path.join("app")).unwrap();
    std::fs::create_dir_all(ws.path.join("notes")).unwrap();
    std::fs::write(ws.path.join("notes/lib.rs"), "notes\n").unwrap();
    std::fs::write(copy.join("wip.rs"), "x\n").unwrap();
    std::fs::write(copy.join("debug.log"), "x\n").unwrap();
    env.workspaces.rescan(&ws.id).unwrap();

    // Each working tree is named after its folder; the plain folder is walked.
    assert_eq!(
        env.found(&ws.id, "lib.rs"),
        [
            candidate("notes/lib.rs", None, FileMatch::Basename),
            candidate("app/src/lib.rs", Some("app"), FileMatch::Basename),
            candidate("copy/src/lib.rs", Some("copy"), FileMatch::Basename),
            candidate("wt/src/lib.rs", Some("wt"), FileMatch::Basename),
        ]
    );
    assert_eq!(
        env.found(&ws.id, "src/lib.rs")[..3],
        [
            candidate("app/src/lib.rs", Some("app"), FileMatch::Exact),
            candidate("copy/src/lib.rs", Some("copy"), FileMatch::Exact),
            candidate("wt/src/lib.rs", Some("wt"), FileMatch::Exact),
        ]
    );
    // Untracked files count; ignored ones do not.
    assert_eq!(
        env.found(&ws.id, "wip.rs"),
        [candidate("copy/wip.rs", Some("copy"), FileMatch::Exact)]
    );
    assert_eq!(env.found(&ws.id, "debug.log"), []);
}

// spec: DMN-028
#[test]
fn removing_a_workspace_deletes_a_real_worktree_folder_and_keeps_the_link_target() {
    let env = env();
    let ws = env.create("x").workspace;
    symlink(&env.root, ws.path.join("link")).unwrap();
    env.worktree_add(&ws.path.join("wt"), "topic");
    std::fs::write(ws.path.join("wt/scratch.txt"), "wip\n").unwrap();

    env.workspaces.remove(&ws.id).unwrap();

    assert!(!ws.path.exists());
    assert_eq!(
        std::fs::read_to_string(env.root.join("README.md")).unwrap(),
        "test repository\n"
    );
    assert_eq!(env.repo.git(&["status", "--porcelain"]).unwrap(), "");
    // The branch of the deleted worktree stays.
    assert_eq!(
        env.repo.git(&["rev-parse", "refs/heads/topic"]).unwrap(),
        env.repo.git(&["rev-parse", "HEAD"]).unwrap()
    );
    assert_eq!(env.workspaces.list().unwrap(), Vec::new());
}
