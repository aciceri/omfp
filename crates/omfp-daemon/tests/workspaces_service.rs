//! L1: the workspace service against the in-memory `FakeGit`, with real folders, files and symlinks in a temp dir
//! and a real SQLite file: creating, scanning, rescanning and removing workspace folders, and finding their files
//! (git working trees are folders holding `.git` that `FakeGit` knows).

use std::collections::BTreeSet;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use omfp_core::{ThreadState, ToolRun, ToolStatus};
use omfp_daemon::git::FakeGit;
use omfp_daemon::paths::DataDir;
use omfp_daemon::store::{Store, StoreError};
use omfp_daemon::threads::{NewThread, Threads};
use omfp_daemon::workspaces::{
    Folder, MAX_CANDIDATES, NewWorkspace, WorkspaceError, WorkspaceView, Workspaces, named_files,
    scan,
};
use omfp_protocol::{CreatedBy, FileMatch};
use serde_json::json;
use tempfile::TempDir;

struct Env {
    _dir: TempDir,
    /// Canonical path of the temp dir.
    root: PathBuf,
    /// `--workspaces-root`: `<root>/workspaces`.
    workspaces_root: PathBuf,
    data: DataDir,
    store: Arc<Store>,
    git: Arc<FakeGit>,
    workspaces: Workspaces,
    /// A fake git working tree at `<root>/repos/app`.
    repo: PathBuf,
}

fn env() -> Env {
    let dir = TempDir::new().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let workspaces_root = root.join("workspaces");
    let data = DataDir::new(root.join("data"));
    std::fs::create_dir_all(data.root()).unwrap();
    let store = Arc::new(Store::open(&data.db()).unwrap());
    let git = Arc::new(FakeGit::new());
    let repo = fake_repo(&git, &root.join("repos").join("app"));
    let workspaces = Workspaces::new(store.clone(), git.clone(), workspaces_root.clone());
    Env {
        _dir: dir,
        root,
        workspaces_root,
        data,
        store,
        git,
        workspaces,
        repo,
    }
}

/// Makes `path` a fake git working tree: a folder holding `.git`, known to `git`.
fn fake_repo(git: &FakeGit, path: &Path) -> PathBuf {
    std::fs::create_dir_all(path.join(".git")).unwrap();
    git.init(path);
    path.to_owned()
}

fn named(name: &str) -> NewWorkspace {
    NewWorkspace {
        name: Some(name.into()),
        ..NewWorkspace::new()
    }
}

fn fallback(name: &str) -> NewWorkspace {
    NewWorkspace {
        fallback_name: Some(name.into()),
        ..NewWorkspace::new()
    }
}

fn linking(path: &Path) -> NewWorkspace {
    NewWorkspace {
        link: Some(path.to_owned()),
        ..NewWorkspace::new()
    }
}

/// The top-level folder `name` of the workspace folder `ws`, a link to `target` when given.
fn folder(ws: &Path, name: &str, target: Option<&Path>) -> Folder {
    Folder {
        name: name.into(),
        path: ws.join(name),
        target: target.map(Path::to_owned),
    }
}

fn names(view: &WorkspaceView) -> Vec<&str> {
    view.folders
        .iter()
        .map(|folder| folder.name.as_str())
        .collect()
}

/// Entries of a workspace folder besides omfp's own `.omfp/` (DMN-088), sorted.
fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name != ".omfp")
        .collect();
    names.sort();
    names
}

fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Writes `contents` to `path`, creating its folders.
fn put(path: &Path, contents: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

impl Env {
    fn create(&self, name: &str) -> WorkspaceView {
        self.workspaces.create(named(name)).unwrap()
    }

    fn threads(&self) -> Threads {
        Threads::new(self.store.clone(), self.data.clone())
    }
}

// spec: DMN-020, DMN-088
#[test]
fn a_new_workspace_is_a_folder_under_the_workspaces_root_with_the_default_views() {
    let env = env();

    let view = env.create("Fix login!");

    assert_eq!(view.workspace.name, "Fix login!");
    assert_eq!(view.workspace.path, env.workspaces_root.join("fix-login"));
    assert_eq!(view.workspace.created_by, CreatedBy::User);
    assert!(view.workspace.path.is_dir());
    assert_eq!(
        std::fs::read_to_string(view.workspace.path.join(".omfp/views.json")).unwrap(),
        omfp_daemon::widgets::DEFAULT_MANIFEST
    );
    assert_eq!(view.folders, Vec::new());
    assert_eq!(
        env.workspaces.get(&view.workspace.id).unwrap(),
        view.workspace
    );
    assert_eq!(env.workspaces.list().unwrap(), vec![view.workspace]);
}

// spec: DMN-020
#[test]
fn names_and_folders_are_unique() {
    let env = env();
    let first = env.create("Fix login");
    std::fs::create_dir_all(env.workspaces_root.join("notes")).unwrap();

    let taken = env.workspaces.create(named("Fix login")).unwrap_err();
    assert!(
        matches!(taken, WorkspaceError::Store(StoreError::Conflict(_))),
        "{taken:?}"
    );
    let same_slug = env.create("fix login");
    let unrecorded_folder = env.create("Notes");
    let blank = env.workspaces.create(named("  ")).unwrap_err();
    assert!(matches!(blank, WorkspaceError::InvalidName(_)), "{blank:?}");
    let renamed = env
        .workspaces
        .rename(&same_slug.workspace.id, "Fix login")
        .unwrap_err();
    assert!(
        matches!(renamed, WorkspaceError::Store(StoreError::Conflict(_))),
        "{renamed:?}"
    );

    assert_eq!(first.workspace.path, env.workspaces_root.join("fix-login"));
    assert_eq!(
        same_slug.workspace.path,
        env.workspaces_root.join("fix-login-2")
    );
    assert_eq!(
        unrecorded_folder.workspace.path,
        env.workspaces_root.join("notes-2")
    );
    assert_eq!(
        entries(&env.workspaces_root),
        vec!["fix-login", "fix-login-2", "notes", "notes-2"]
    );
    // Renaming keeps the folder.
    let view = env
        .workspaces
        .rename(&same_slug.workspace.id, "Other")
        .unwrap();
    assert_eq!(view.workspace.name, "Other");
    assert_eq!(view.workspace.path, same_slug.workspace.path);
}

// spec: DMN-020
#[test]
fn default_and_fallback_names_are_made_unique() {
    let env = env();

    let created: Vec<(String, PathBuf)> = [
        NewWorkspace::new(),
        NewWorkspace::new(),
        fallback("Fix login"),
        fallback("Fix login"),
        fallback("  "),
    ]
    .into_iter()
    .map(|new| {
        let ws = env.workspaces.create(new).unwrap().workspace;
        (ws.name, ws.path)
    })
    .collect();

    let root = &env.workspaces_root;
    assert_eq!(
        created,
        vec![
            ("workspace".into(), root.join("workspace")),
            ("workspace 2".into(), root.join("workspace-2")),
            ("Fix login".into(), root.join("fix-login")),
            ("Fix login 2".into(), root.join("fix-login-2")),
            ("workspace 3".into(), root.join("workspace-3")),
        ]
    );
}

// spec: DMN-020
#[test]
fn a_workspace_created_with_a_link_is_a_new_folder_linking_the_directory() {
    let env = env();
    let alias = env.root.join("alias");
    symlink(&env.repo, &alias).unwrap();
    let notes = env.root.join("notes");
    std::fs::create_dir_all(&notes).unwrap();

    let view = env.workspaces.create(linking(&alias)).unwrap();

    // The link points to the canonical directory, named after it.
    assert_eq!(view.workspace.name, "app");
    let ws = env.workspaces_root.join("app");
    assert_eq!(view.workspace.path, ws);
    assert_eq!(view.folders, [folder(&ws, "app", Some(&env.repo))]);
    assert_eq!(std::fs::read_link(ws.join("app")).unwrap(), env.repo);

    // Any directory, git or not.
    let plain = env.workspaces.create(linking(&notes)).unwrap();
    assert_eq!(plain.workspace.name, "notes");
    assert_eq!(
        plain.folders,
        [folder(&plain.workspace.path, "notes", Some(&notes))]
    );

    // Names default to the directory's folder name, made unique; a given name or fallback wins.
    let again = env.workspaces.create(linking(&env.repo)).unwrap();
    assert_eq!(again.workspace.name, "app 2");
    assert_eq!(again.workspace.path, env.workspaces_root.join("app-2"));
    let docs = env
        .workspaces
        .create(NewWorkspace {
            name: Some("Docs".into()),
            ..linking(&env.repo)
        })
        .unwrap();
    let titled = env
        .workspaces
        .create(NewWorkspace {
            fallback_name: Some("Fix login".into()),
            ..linking(&env.repo)
        })
        .unwrap();
    for view in [&again, &docs, &titled] {
        assert_eq!(names(view), vec!["app"]);
    }
    assert_eq!(
        (docs.workspace.name.as_str(), titled.workspace.name.as_str()),
        ("Docs", "Fix login")
    );
    assert_eq!(
        entries(&env.workspaces_root),
        vec!["app", "app-2", "docs", "fix-login", "notes"]
    );
}

// spec: DMN-020
#[test]
fn a_bad_link_creates_nothing() {
    let env = env();
    let notes = env.root.join("notes");
    std::fs::create_dir_all(&notes).unwrap();
    std::fs::write(notes.join("todo.txt"), "x").unwrap();

    for path in [env.root.join("missing"), notes.join("todo.txt")] {
        let error = env.workspaces.create(linking(&path)).unwrap_err();
        assert!(
            matches!(error, WorkspaceError::NotADirectory(_)),
            "{}: {error:?}",
            path.display()
        );
    }

    assert_eq!(env.workspaces.list().unwrap(), Vec::new());
    assert!(!env.workspaces_root.exists());
}

// spec: ARC-009
#[test]
fn workspace_provenance_is_recorded() {
    let env = env();
    let home = env.create("home");
    let creator = env
        .threads()
        .create(NewThread::new("agent", &home.workspace.id))
        .unwrap();

    let view = env
        .workspaces
        .create(NewWorkspace {
            created_by: CreatedBy::Thread {
                thread_id: creator.id.clone(),
            },
            ..named("made by agent")
        })
        .unwrap();
    assert_eq!(
        env.workspaces.get(&view.workspace.id).unwrap().created_by,
        CreatedBy::Thread {
            thread_id: creator.id,
        }
    );

    let unknown = env
        .workspaces
        .create(NewWorkspace {
            created_by: CreatedBy::Thread {
                thread_id: "01JUNKNOWNTHREAD0000000000".into(),
            },
            ..named("orphan")
        })
        .unwrap_err();
    assert!(
        matches!(unknown, WorkspaceError::Store(StoreError::NotFound { .. })),
        "{unknown:?}"
    );
    assert!(!env.workspaces_root.join("orphan").exists());
}

// spec: DMN-022
#[test]
fn a_scan_lists_the_visible_directories_and_links_to_directories_by_name() {
    let env = env();
    let ws = env.create("scan").workspace;
    let path = &ws.path;
    symlink(&env.repo, path.join("app")).unwrap();
    // A relative link is reported as written.
    symlink("../../repos/app", path.join("rel")).unwrap();
    fake_repo(&env.git, &path.join("lib"));
    std::fs::create_dir_all(path.join("group").join("inner")).unwrap();
    std::fs::create_dir_all(path.join(".omp")).unwrap();
    std::fs::write(path.join("README.md"), "x").unwrap();
    std::fs::create_dir_all(env.repo.join("src")).unwrap();
    symlink(env.repo.join("src"), path.join("sub")).unwrap();
    symlink(env.root.join("missing"), path.join("dangling")).unwrap();
    std::fs::write(env.root.join("file.txt"), "x").unwrap();
    symlink(env.root.join("file.txt"), path.join("file-link")).unwrap();

    let (view, changed) = env.workspaces.rescan(&ws.id).unwrap();

    assert!(changed);
    let expected = vec![
        folder(path, "app", Some(&env.repo)),
        folder(path, "group", None),
        folder(path, "lib", None),
        folder(path, "rel", Some(Path::new("../../repos/app"))),
        folder(path, "sub", Some(&env.repo.join("src"))),
    ];
    assert_eq!(view.folders, expected);
    assert_eq!(scan(path).unwrap(), expected);
    assert_eq!(env.workspaces.folders(&ws.id).unwrap(), expected);
}

// spec: DMN-023
#[test]
fn a_rescan_reports_a_change_only_when_the_folders_differ() {
    let env = env();
    let ws = env.create("x").workspace;
    let rescan = || env.workspaces.rescan(&ws.id).unwrap();

    assert_eq!(
        rescan(),
        (
            WorkspaceView {
                workspace: ws.clone(),
                folders: Vec::new()
            },
            false
        )
    );
    symlink(&env.repo, ws.path.join("app")).unwrap();
    // Until rescanned, the last scan is reported.
    assert_eq!(env.workspaces.folders(&ws.id).unwrap(), Vec::new());
    let (view, changed) = rescan();
    assert!(changed);
    assert_eq!(names(&view), vec!["app"]);
    assert_eq!(env.workspaces.folders(&ws.id).unwrap(), view.folders);
    assert!(!rescan().1);
    // Files, inside a folder or beside them, change no folder.
    std::fs::write(ws.path.join("notes.txt"), "x").unwrap();
    std::fs::write(env.repo.join("changed.txt"), "x").unwrap();
    assert!(!rescan().1);
    std::fs::create_dir(ws.path.join("notes")).unwrap();
    let (view, changed) = rescan();
    assert!(changed);
    assert_eq!(names(&view), vec!["app", "notes"]);
    std::fs::remove_file(ws.path.join("app")).unwrap();
    std::fs::remove_dir(ws.path.join("notes")).unwrap();
    let (view, changed) = rescan();
    assert!(changed);
    assert_eq!(view.folders, Vec::new());
}

// spec: DMN-027
#[test]
fn threads_are_listed_per_workspace_and_two_workspaces_may_link_the_same_folder() {
    let env = env();
    let a = env
        .workspaces
        .create(NewWorkspace {
            name: Some("a".into()),
            ..linking(&env.repo)
        })
        .unwrap();
    let b = env
        .workspaces
        .create(NewWorkspace {
            name: Some("b".into()),
            ..linking(&env.repo)
        })
        .unwrap();
    let threads = env.threads();
    let first = threads
        .create(NewThread::new("first", &a.workspace.id))
        .unwrap();
    let second = threads
        .create(NewThread::new("second", &a.workspace.id))
        .unwrap();

    assert_eq!(
        a.folders,
        [folder(&a.workspace.path, "app", Some(&env.repo))]
    );
    assert_eq!(
        b.folders,
        [folder(&b.workspace.path, "app", Some(&env.repo))]
    );
    assert_ne!(a.folders[0].path, b.folders[0].path);
    assert_eq!(
        env.store.workspace_thread_ids(&a.workspace.id).unwrap(),
        vec![first.id, second.id]
    );
    assert_eq!(
        env.store.workspace_thread_ids(&b.workspace.id).unwrap(),
        Vec::<String>::new()
    );
}

// spec: DMN-028
#[test]
fn a_workspace_is_not_removed_while_a_thread_lives_in_it() {
    let env = env();
    let ws = env.create("x").workspace;
    let threads = env.threads();
    let thread = threads.create(NewThread::new("t", &ws.id)).unwrap();
    threads.archive(&thread.id).unwrap();

    let refused = env.workspaces.remove(&ws.id).unwrap_err();
    assert!(
        matches!(refused, WorkspaceError::HasThreads(_)),
        "{refused:?}"
    );
    assert!(ws.path.is_dir());
    assert_eq!(env.workspaces.list().unwrap(), vec![ws.clone()]);

    threads.delete(&thread.id).unwrap();
    env.workspaces.check_removal(&ws.id).unwrap();
    env.workspaces.remove(&ws.id).unwrap();
    assert!(!ws.path.exists());
    let gone = env.workspaces.remove(&ws.id).unwrap_err();
    assert!(
        matches!(gone, WorkspaceError::Store(StoreError::NotFound { .. })),
        "{gone:?}"
    );
}

// spec: DMN-028
#[test]
fn a_workspace_is_not_removed_while_one_of_its_threads_is_being_deleted() {
    let env = env();
    let ws = env.create("x").workspace;

    let first = env.workspaces.hold_removal(&ws.id);
    let second = env.workspaces.hold_removal(&ws.id);
    let refused = env.workspaces.check_removal(&ws.id).unwrap_err();
    assert!(
        matches!(refused, WorkspaceError::HasThreads(_)),
        "{refused:?}"
    );
    // Each deletion holds the workspace until it ends.
    drop(first);
    let refused = env.workspaces.remove(&ws.id).unwrap_err();
    assert!(
        matches!(refused, WorkspaceError::HasThreads(_)),
        "{refused:?}"
    );
    assert!(ws.path.is_dir());

    drop(second);
    env.workspaces.remove(&ws.id).unwrap();
    assert!(!exists(&ws.path));
}

// spec: DMN-028
#[test]
fn removing_a_workspace_deletes_its_folder_with_its_clones_and_worktree_folders() {
    let env = env();
    let ws = env.create("x").workspace;
    put(&env.repo.join("README.md"), "keep");
    symlink(&env.repo, ws.path.join("app")).unwrap();
    fake_repo(&env.git, &ws.path.join("lib"));
    put(&ws.path.join("lib/src/lib.rs"), "x");
    // A linked worktree's folder: a `.git` file naming its main repository.
    put(
        &ws.path.join("wt/.git"),
        &format!("gitdir: {}/.git/worktrees/wt\n", env.repo.display()),
    );
    put(&ws.path.join("wt/README.md"), "work");
    put(&ws.path.join("notes.txt"), "x");

    env.workspaces.remove(&ws.id).unwrap();

    assert!(!exists(&ws.path));
    assert_eq!(
        std::fs::read_to_string(env.repo.join("README.md")).unwrap(),
        "keep"
    );
    assert!(env.repo.join(".git").is_dir());
    assert_eq!(env.workspaces.list().unwrap(), Vec::new());
    let gone = env.workspaces.get(&ws.id).unwrap_err();
    assert!(
        matches!(gone, WorkspaceError::Store(StoreError::NotFound { .. })),
        "{gone:?}"
    );
}

// spec: DMN-028
#[test]
fn nothing_outside_the_folder_is_deleted() {
    let env = env();
    let notes = env.root.join("notes");
    fake_repo(&env.git, &notes.join("lib"));
    std::fs::write(notes.join("todo.txt"), "x").unwrap();
    let file = env.root.join("todo.txt");
    std::fs::write(&file, "x").unwrap();
    let ws = env.create("x").workspace;
    symlink(&env.repo, ws.path.join("app")).unwrap();
    symlink(&notes, ws.path.join("notes")).unwrap();
    symlink(&file, ws.path.join("todo.txt")).unwrap();

    env.workspaces.remove(&ws.id).unwrap();

    assert!(!exists(&ws.path));
    assert_eq!(env.workspaces.list().unwrap(), Vec::new());
    assert_eq!(entries(&notes), vec!["lib", "todo.txt"]);
    assert!(env.repo.join(".git").is_dir());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "x");
}

fn found(
    env: &Env,
    id: &str,
    query: &str,
    mentioned: &[&str],
) -> Vec<(String, Option<String>, FileMatch, bool)> {
    let mentioned = mentioned.iter().map(|&path| path.to_owned()).collect();
    env.workspaces
        .find_file(id, query, &mentioned, false)
        .unwrap()
        .candidates
        .into_iter()
        .map(|candidate| {
            (
                candidate.path,
                candidate.repo,
                candidate.matched,
                candidate.mentioned,
            )
        })
        .collect()
}

fn candidate(
    path: &str,
    repo: Option<&str>,
    matched: FileMatch,
    mentioned: bool,
) -> (String, Option<String>, FileMatch, bool) {
    (path.into(), repo.map(Into::into), matched, mentioned)
}

/// A workspace linking the working trees `app` (the env's repository) and `lib` (another one), with a plain folder
/// `notes` and a hidden one.
fn find_env() -> (Env, String, PathBuf) {
    let env = env();
    let ws = env.create("find").workspace;
    let lib = fake_repo(&env.git, &env.root.join("repos").join("lib"));
    put(&env.repo.join("src/theme.ts"), "app\n");
    put(&env.repo.join("src/app.ts"), "app\n");
    put(&lib.join("ui/theme.ts"), "lib\n");
    put(&lib.join("build/theme.ts"), "ignored\n");
    env.git.ignore(&lib, "build");
    put(&ws.path.join("notes/theme.ts"), "notes\n");
    put(&ws.path.join(".hidden/theme.ts"), "hidden\n");
    // A link inside a walked folder is not followed.
    symlink(&lib, ws.path.join("notes/lib-link")).unwrap();
    symlink(&env.repo, ws.path.join("app")).unwrap();
    symlink(&lib, ws.path.join("lib")).unwrap();
    env.workspaces.rescan(&ws.id).unwrap();
    (env, ws.id, ws.path)
}

// spec: DMN-092, UI-731
#[test]
fn workspace_folder_search_reaches_nested_matches_beyond_twenty_thousand_entries() {
    let (env, id, folder) = find_env();
    let large = folder.join("large");
    std::fs::create_dir_all(large.join("tail")).unwrap();
    for index in 0..20_001 {
        std::fs::File::create(large.join(format!("entry-{index:05}"))).unwrap();
    }
    put(&large.join("tail/needle.md"), "needle\n");
    env.workspaces.rescan(&id).unwrap();
    let result = env
        .workspaces
        .find_file(&id, "lrg/tl/ndl", &BTreeSet::new(), true)
        .unwrap();
    assert_eq!(
        result
            .candidates
            .iter()
            .map(|file| file.path.as_str())
            .collect::<Vec<_>>(),
        ["large/tail/needle.md"]
    );
}

// spec: DMN-092
#[test]
fn fuzzy_queries_search_every_working_tree_and_the_folder_without_changing_strict_lookup() {
    let (env, id, _) = find_env();
    let named = BTreeSet::new();
    let result = env
        .workspaces
        .find_file(&id, "THEM TS", &named, true)
        .unwrap();
    let paths: Vec<_> = result
        .candidates
        .iter()
        .map(|file| (file.path.as_str(), file.repo.as_deref()))
        .collect();
    assert_eq!(
        paths,
        [
            ("notes/theme.ts", None),
            ("app/src/theme.ts", Some("app")),
            ("lib/ui/theme.ts", Some("lib"))
        ]
    );
    assert!(
        result
            .candidates
            .iter()
            .all(|file| file.matched == FileMatch::Fuzzy)
    );
    let app = env
        .workspaces
        .find_file(&id, "APP THMTS", &named, true)
        .unwrap();
    assert_eq!(app.candidates[0].path, "app/src/theme.ts");
    assert_eq!(
        env.workspaces
            .find_file(&id, "THEM TS", &named, false)
            .unwrap()
            .candidates,
        Vec::new()
    );
}

// spec: DMN-092
#[test]
fn fuzzy_filtering_precedes_the_result_limit_so_later_working_trees_remain_searchable() {
    let (env, id, _) = find_env();
    for index in 0..70 {
        put(&env.repo.join(format!("filler-{index:02}.ts")), "filler\n");
    }
    let named = BTreeSet::new();
    let initial = env.workspaces.find_file(&id, "", &named, true).unwrap();
    assert_eq!(initial.candidates.len(), MAX_CANDIDATES);
    assert!(initial.truncated);
    assert!(
        !initial
            .candidates
            .iter()
            .any(|file| file.repo.as_deref() == Some("lib"))
    );
    let narrowed = env
        .workspaces
        .find_file(&id, "LB U THMTS", &named, true)
        .unwrap();
    assert_eq!(
        narrowed
            .candidates
            .iter()
            .map(|file| file.path.as_str())
            .collect::<Vec<_>>(),
        ["lib/ui/theme.ts"]
    );
    assert!(!narrowed.truncated);
}

// spec: DMN-092, DMN-312
#[test]
fn bare_and_partial_names_find_files_of_the_working_trees_and_the_folder() {
    let (env, id, _) = find_env();

    // A bare name: every file of that name, shorter paths first; git-ignored and hidden files and files behind a
    // link inside a folder are left out.
    assert_eq!(
        found(&env, &id, "theme.ts", &[]),
        [
            candidate("notes/theme.ts", None, FileMatch::Basename, false),
            candidate("app/src/theme.ts", Some("app"), FileMatch::Basename, false),
            candidate("lib/ui/theme.ts", Some("lib"), FileMatch::Basename, false),
        ]
    );
    // A path relative to a working tree is exact.
    assert_eq!(
        found(&env, &id, "ui/theme.ts", &[])[0],
        candidate("lib/ui/theme.ts", Some("lib"), FileMatch::Exact, false)
    );
    // A path relative to a working tree is exact; the other files of that name follow.
    assert_eq!(
        found(&env, &id, "src/theme.ts", &[])[0],
        candidate("app/src/theme.ts", Some("app"), FileMatch::Exact, false)
    );
    // The end of a path matches at a component boundary.
    assert_eq!(
        found(&env, &id, "pp/src/app.ts", &[]),
        [candidate(
            "app/src/app.ts",
            Some("app"),
            FileMatch::Basename,
            false
        )]
    );
    assert_eq!(
        found(&env, &id, "./app/src/../src/app.ts", &[]),
        [candidate(
            "app/src/app.ts",
            Some("app"),
            FileMatch::Exact,
            false
        )]
    );
    assert_eq!(found(&env, &id, "missing.ts", &[]), []);
    let outside = env
        .workspaces
        .find_file(&id, "../x.ts", &BTreeSet::new(), false);
    assert!(
        matches!(outside, Err(WorkspaceError::OutsideFolder(_))),
        "{outside:?}"
    );
    // An absolute path outside the folder names no file of the workspace, even one named like them.
    assert_eq!(found(&env, &id, "/elsewhere/src/theme.ts", &[]), []);
}

// spec: DMN-092
#[test]
fn a_top_level_link_to_a_plain_folder_is_walked_without_following_inner_links() {
    let env = env();
    let ws = env.create("plain").workspace;
    let shared = env.root.join("shared");
    let outside = env.root.join("outside");
    put(&shared.join("guide.md"), "guide\n");
    put(&shared.join("deep/more.md"), "more\n");
    put(&shared.join(".secret.md"), "hidden\n");
    put(&outside.join("away.md"), "away\n");
    symlink(&outside, shared.join("out")).unwrap();
    symlink(&shared, ws.path.join("shared")).unwrap();
    put(&ws.path.join("top.md"), "top\n");
    env.workspaces.rescan(&ws.id).unwrap();

    assert_eq!(
        found(&env, &ws.id, "guide.md", &[]),
        [candidate(
            "shared/guide.md",
            None,
            FileMatch::Basename,
            false
        )]
    );
    assert_eq!(
        found(&env, &ws.id, "more.md", &[]),
        [candidate(
            "shared/deep/more.md",
            None,
            FileMatch::Basename,
            false
        )]
    );
    assert_eq!(
        found(&env, &ws.id, "top.md", &[]),
        [candidate("top.md", None, FileMatch::Exact, false)]
    );
    assert_eq!(found(&env, &ws.id, ".secret.md", &[]), []);
    assert_eq!(found(&env, &ws.id, "away.md", &[]), []);
}

// spec: DMN-092
#[test]
fn a_workspace_folder_that_is_a_working_tree_lists_its_folders_files_itself() {
    let env = env();
    let ws = env.create("mono").workspace;
    fake_repo(&env.git, &ws.path);
    put(&ws.path.join("src/main.rs"), "main\n");
    put(&ws.path.join("notes/main.rs"), "ignored\n");
    env.git.ignore(&ws.path, "notes");
    put(&env.repo.join("src/main.rs"), "app\n");
    symlink(&env.repo, ws.path.join("app")).unwrap();
    env.workspaces.rescan(&ws.id).unwrap();

    // Its own listing leaves out what it ignores; a nested working tree lists its own files.
    assert_eq!(
        found(&env, &ws.id, "main.rs", &[]),
        [
            candidate("src/main.rs", Some("mono"), FileMatch::Basename, false),
            candidate("app/src/main.rs", Some("app"), FileMatch::Basename, false),
        ]
    );
    assert_eq!(
        found(&env, &ws.id, "src/main.rs", &[])[..2],
        [
            candidate("src/main.rs", Some("mono"), FileMatch::Exact, false),
            candidate("app/src/main.rs", Some("app"), FileMatch::Exact, false),
        ]
    );
}

// spec: DMN-092
#[test]
fn a_suffix_match_ranks_before_name_matches() {
    let (env, id, _) = find_env();
    put(&env.repo.join("deep/src/theme.ts"), "deep\n");
    assert_eq!(
        found(&env, &id, "deep/src/theme.ts", &[])[0].2,
        FileMatch::Exact
    );
    let ranked = found(&env, &id, "x/src/theme.ts", &[]);
    assert_eq!(ranked.len(), 4);
    let suffixed = found(&env, &id, "src/theme.ts", &[]);
    assert_eq!(
        suffixed[..2],
        [
            candidate("app/src/theme.ts", Some("app"), FileMatch::Exact, false),
            candidate(
                "app/deep/src/theme.ts",
                Some("app"),
                FileMatch::Suffix,
                false
            ),
        ]
    );
}

// spec: DMN-092
#[test]
fn files_the_thread_names_rank_first_among_equal_matches() {
    let (env, id, folder) = find_env();
    // Relative to the folder, to a working tree, or absolute through the link's target.
    for mentioned in [
        "app/src/theme.ts".to_owned(),
        "src/theme.ts".to_owned(),
        env.repo.join("src/theme.ts").to_string_lossy().into_owned(),
        folder
            .join("app/src/theme.ts")
            .to_string_lossy()
            .into_owned(),
    ] {
        assert_eq!(
            found(&env, &id, "theme.ts", &[&mentioned])[0],
            candidate("app/src/theme.ts", Some("app"), FileMatch::Basename, true),
            "{mentioned}"
        );
    }

    let mut state = ThreadState::default();
    state.tools.push(ToolRun {
        tool_call_id: "c1".into(),
        tool_name: "read".into(),
        args: Some(json!({ "path": "app/src/theme.ts:3-9" })),
        intent: None,
        status: ToolStatus::Succeeded,
        partial_result: None,
        preview: None,
        result: None,
        background: None,
    });
    let named = named_files(&state);
    assert_eq!(
        env.workspaces
            .find_file(&id, "theme.ts", &named, false)
            .unwrap()
            .candidates[0]
            .path,
        "app/src/theme.ts"
    );
}

// spec: DMN-092
#[test]
fn at_most_fifty_candidates_are_returned() {
    let (env, id, _) = find_env();
    for index in 0..60 {
        put(&env.repo.join(format!("many/{index:02}/x.ts")), "x\n");
    }
    let result = env
        .workspaces
        .find_file(&id, "x.ts", &BTreeSet::new(), false)
        .unwrap();
    assert_eq!(result.candidates.len(), MAX_CANDIDATES);
    assert_eq!(MAX_CANDIDATES, 50);
    assert!(result.truncated);
    assert_eq!(result.candidates[0].path, "app/many/00/x.ts");
}
