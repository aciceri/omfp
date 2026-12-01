//! Polling of watched workspaces (DMN-023), with no filesystem watcher: every [`POLL`] the cheap check of each watched
//! workspace (its [`fingerprint`]), and a rescan only when the fingerprint is new or changed. The fingerprint does
//! not see `.omfp/`, so every round also reads the views and widget folders again (DMN-082; a rescan does it as part
//! of its work). A workspace is watched while a client subscribes to `views/<id>` or `jobs/<id>` or to the
//! `thread/<id>` of one of its threads, or while one of its threads runs omp. Every round also looks at the declared
//! jobs file of every workspace, watched or not (DMN-322), and compares the MCP configs of the running threads with
//! the ones their omp read (DMN-201).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use omfp_protocol::ErrorBody;
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;
use tracing::warn;

use super::{Services, blocking};
use crate::store::Store;
use crate::supervisor::Supervisor;
use crate::workspaces::{Fingerprint, fingerprint};

/// How often watched workspaces get the cheap check.
pub(crate) const POLL: Duration = Duration::from_secs(2);

impl Services {
    /// Polls the watched workspaces until the returned task is aborted (DMN-023).
    pub fn spawn_polls(&self) -> JoinHandle<()> {
        let services = self.clone();
        tokio::spawn(async move {
            let mut scanned = HashMap::new();
            let mut ticks = tokio::time::interval(POLL);
            ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                if let Err(error) = services.poll(&mut scanned).await {
                    warn!(error = %error.message, "workspace poll failed");
                }
            }
        })
    }

    /// One round: a rescan of each watched workspace whose fingerprint is new or changed, the views of the others,
    /// the jobs files of all. `scanned` keeps the fingerprint each watched workspace had at its last rescan.
    async fn poll(&self, scanned: &mut HashMap<String, Fingerprint>) -> Result<(), ErrorBody> {
        self.supervisor.check_mcp_configs().await;
        // Jobs run without windows: an edit of their file applies whether anyone watches the workspace or not.
        self.declared.poll_files().await;
        let (store, supervisor) = (Arc::clone(&self.store), self.supervisor.clone());
        let watched = blocking(move || watched(&store, &supervisor)).await?;
        // A workspace watched again starts with a rescan.
        scanned.retain(|id, _| watched.iter().any(|(watched, _)| watched == id));
        for (id, path) in watched {
            // Taken before the rescan: a change while it runs is seen by the next round.
            let now = blocking(move || Ok(fingerprint(&path))).await?;
            if scanned.get(&id) == Some(&now) {
                self.refresh_views(&id).await;
                continue;
            }
            if let Err(error) = self.rescan(&id).await {
                warn!(workspace = %id, error = %error.message, "workspace scan failed");
            }
            scanned.insert(id, now);
        }
        Ok(())
    }
}

/// The watched workspaces with their folders, oldest first.
fn watched(store: &Store, supervisor: &Supervisor) -> Result<Vec<(String, PathBuf)>, ErrorBody> {
    let holding: HashSet<String> = store
        .threads()?
        .into_iter()
        .filter(|thread| supervisor.watchers(&thread.id) > 0 || supervisor.is_running(&thread.id))
        .map(|thread| thread.workspace_id)
        .collect();
    Ok(store
        .workspaces()?
        .into_iter()
        .filter(|ws| holding.contains(&ws.id) || supervisor.workspace_watchers(&ws.id) > 0)
        .map(|ws| (ws.id, ws.path))
        .collect())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use omfp_core::ThreadEvent;
    use omp_rpc::{RpcAgentEvent, RpcNotification};
    use tempfile::TempDir;
    use tokio::time::Instant;

    use super::*;
    use crate::agent::FakeLauncher;
    use crate::git::{FakeGit, Git};
    use crate::paths::DataDir;
    use crate::server::services::AbortOnDrop;
    use crate::supervisor::SupervisorConfig;
    use crate::threads::{NewThread, Threads};
    use crate::workspaces::{NewWorkspace, Workspaces};

    struct Harness {
        dir: TempDir,
        services: Services,
        launcher: FakeLauncher,
        /// The rescans the harness itself made.
        baseline: usize,
        /// A workspace holding one folder, `app`.
        workspace: String,
        app: PathBuf,
    }

    async fn harness() -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let data = DataDir::new(dir.path().join("data"));
        std::fs::create_dir_all(data.root()).unwrap();
        let root = dir.path().join("workspaces");
        let store = Arc::new(Store::open(&data.db()).unwrap());
        let threads = Arc::new(Threads::new(Arc::clone(&store), data.clone()));
        let workspaces = Arc::new(Workspaces::new(
            Arc::clone(&store),
            Arc::new(FakeGit::new()) as Arc<dyn Git>,
            root,
        ));
        let view = workspaces.create(NewWorkspace::new()).unwrap();
        let app = view.workspace.path.join("app");
        std::fs::create_dir_all(&app).unwrap();
        let widgets = Arc::new(crate::widgets::Widgets::new(None));
        let launcher = FakeLauncher::new();
        let supervisor = Supervisor::new(
            Arc::new(launcher.clone()),
            Arc::clone(&threads),
            Arc::clone(&workspaces),
            data,
            SupervisorConfig::new("omp"),
        );
        let services = Services::new(
            store,
            threads,
            workspaces,
            supervisor,
            widgets,
            Arc::new(crate::jobs::declared::SystemClock),
        )
        .await
        .unwrap();
        Harness {
            dir,
            baseline: services.workspaces.rescans(),
            services,
            launcher,
            workspace: view.workspace.id,
            app,
        }
    }

    impl Harness {
        /// The rescans of the workspace folder since the harness was made.
        fn rescans(&self) -> usize {
            self.services.workspaces.rescans() - self.baseline
        }

        fn thread(&self) -> String {
            self.services
                .threads
                .create(NewThread::new("t", &self.workspace))
                .unwrap()
                .id
        }

        fn index_folders(&self) -> Vec<String> {
            self.services.index.with_state(|index| {
                index
                    .workspaces
                    .iter()
                    .find(|ws| ws.id == self.workspace)
                    .map_or_default(|ws| {
                        ws.folders
                            .iter()
                            .map(|folder| folder.name.clone())
                            .collect()
                    })
            })
        }
    }

    /// Lets paused time run to `at` seconds after the start of the test (`start`), between two polls.
    async fn until(start: Instant, at: u64) {
        tokio::time::sleep_until(start + Duration::from_secs(at)).await;
    }

    // spec: DMN-023
    #[tokio::test(start_paused = true)]
    async fn unwatched_workspaces_are_not_polled() {
        let h = harness().await;
        let start = Instant::now();
        let _polls = AbortOnDrop(h.services.spawn_polls());

        until(start, 61).await;

        assert_eq!(h.rescans(), 0);
    }

    // spec: DMN-322
    #[tokio::test]
    async fn a_poll_round_applies_the_jobs_file_of_an_unwatched_workspace() {
        use omfp_protocol::{JobRunStatus, JobsEvent};

        let h = harness().await;
        let folder = h.app.parent().unwrap().to_owned();
        let log = h.services.declared.log(&h.workspace).await.unwrap();
        let mut events = log.listen();
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(30), events.recv())
                .await
                .expect("no jobs event came")
                .unwrap()
                .event
                .clone()
        };
        let service = |enabled: bool| {
            serde_json::json!({ "jobs": { "watch": {
                "trigger": "service", "command": "while true; do sleep 0.01; done", "enabled": enabled
            } } })
            .to_string()
        };
        std::fs::create_dir_all(folder.join(".omfp")).unwrap();
        std::fs::write(folder.join(".omfp/jobs.json"), service(true)).unwrap();

        h.services.poll(&mut HashMap::new()).await.unwrap();

        let run = loop {
            if let JobsEvent::RunStarted { run } = next().await {
                break run;
            }
        };
        std::fs::write(folder.join(".omfp/jobs.json"), service(false)).unwrap();

        h.services.poll(&mut HashMap::new()).await.unwrap();

        let ended = loop {
            if let JobsEvent::RunEnded { run } = next().await {
                break run;
            }
        };
        assert_eq!((ended.id, ended.status), (run.id, JobRunStatus::Killed));
        assert_eq!(h.rescans(), 0, "the workspace was never rescanned");
    }

    // spec: DMN-023, DMN-022
    #[tokio::test(start_paused = true)]
    async fn a_watched_workspace_is_rescanned_only_when_the_cheap_check_sees_a_change() {
        let h = harness().await;
        let _watch = h.services.supervisor.watch_workspace(&h.workspace);
        let start = Instant::now();
        let _polls = AbortOnDrop(h.services.spawn_polls());
        until(start, 1).await;
        assert_eq!(
            (h.rescans(), h.index_folders()),
            (1, vec!["app".to_owned()]),
            "the first poll scans"
        );
        until(start, 29).await;
        assert_eq!(h.rescans(), 1, "14 cheap checks, nothing changed");

        // A new link (a new top-level entry): the rescan updates the index.
        let lib = h.dir.path().join("src/lib");
        std::fs::create_dir_all(&lib).unwrap();
        let folder = h.app.parent().unwrap();
        std::os::unix::fs::symlink(&lib, folder.join("lib")).unwrap();
        until(start, 31).await;
        assert_eq!(h.rescans(), 2);
        assert_eq!(h.index_folders(), ["app", "lib"]);
    }

    // spec: DMN-023
    #[tokio::test(start_paused = true)]
    async fn a_tool_runs_end_lists_a_new_folder_without_waiting_for_a_poll() {
        let h = harness().await;
        let thread = h.thread();
        h.services.supervisor.start(&thread).await.unwrap();
        let _rescans = AbortOnDrop(h.services.spawn_rescans());

        // The agent's `git clone` makes a folder; no poll runs.
        std::fs::create_dir(h.app.parent().unwrap().join("shop")).unwrap();
        h.launcher.process(0).emit(vec![tool_end()]);

        tokio::time::timeout(Duration::from_secs(10), async {
            while h.index_folders() != ["app", "shop"] {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the tool run's end lists the new folder");
    }

    // spec: DMN-023
    #[tokio::test(start_paused = true)]
    async fn only_tools_that_can_change_files_trigger_a_rescan() {
        let h = harness().await;
        let thread = h.thread();
        h.services.supervisor.start(&thread).await.unwrap();
        let _rescans = AbortOnDrop(h.services.spawn_rescans());
        let before = h.rescans();

        for name in ["read", "grep", "glob", "web_search", "todo", "ask"] {
            h.launcher.process(0).emit(vec![tool_end_named(name)]);
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(h.rescans(), before, "read-only tools rescan nothing");

        h.launcher.process(0).emit(vec![tool_end_named("edit")]);
        tokio::time::timeout(Duration::from_secs(10), async {
            while h.rescans() == before {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("an `edit` end runs a rescan");
    }

    fn tool_end_named(name: &str) -> RpcNotification {
        let mut frame = tool_end();
        if let RpcNotification::RpcAgentEvent(RpcAgentEvent::ToolExecutionEnd(end)) = &mut frame {
            name.clone_into(&mut end.tool_name);
        }
        frame
    }

    /// The `tool_execution_end` of the recorded bash scenario.
    fn tool_end() -> RpcNotification {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/threads")
            .join(omfp_core::OMP_VERSION)
            .join("bash_tool_call.jsonl");
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<ThreadEvent>(line).unwrap())
            .find_map(|event| match event {
                ThreadEvent::Omp {
                    frame:
                        frame @ RpcNotification::RpcAgentEvent(RpcAgentEvent::ToolExecutionEnd(_)),
                } => Some(frame),
                _ => None,
            })
            .unwrap()
    }

    // spec: DMN-023
    #[tokio::test(start_paused = true)]
    async fn a_watched_or_running_thread_makes_its_workspace_watched() {
        let h = harness().await;
        let thread = h.thread();
        let start = Instant::now();
        let _polls = AbortOnDrop(h.services.spawn_polls());
        until(start, 1).await;
        assert_eq!(h.rescans(), 0);

        // A client on `thread/<id>`.
        let watch = h.services.supervisor.watch(&thread, 1, true).await.unwrap();
        until(start, 3).await;
        assert_eq!(h.rescans(), 1);
        drop(watch);
        until(start, 61).await;
        assert_eq!(h.rescans(), 1, "unwatched again");

        // The thread's omp runs (its start lists the folders for its roots).
        h.services.supervisor.start(&thread).await.unwrap();
        let (started, scans) = (Instant::now(), h.rescans());
        tokio::time::sleep_until(started + POLL).await;
        assert_eq!(h.rescans(), scans + 1);
    }

    // spec: DMN-082, AGT-013
    #[tokio::test(start_paused = true)]
    async fn every_poll_round_reads_the_views_of_a_watched_workspace_without_a_rescan() {
        let h = harness().await;
        // The folder exists already: a new top-level entry is a change of the fingerprint.
        let folder = h.app.parent().unwrap().join(".omfp");
        std::fs::create_dir_all(folder.join("widgets")).unwrap();
        let log = h.services.views_log(&h.workspace).await.unwrap();
        let _watch = h.services.supervisor.watch_workspace(&h.workspace);
        let start = Instant::now();
        let _polls = AbortOnDrop(h.services.spawn_polls());
        until(start, 1).await;
        assert_eq!(h.rescans(), 1);
        assert_eq!(log.with_state(|views| views.widgets.len()), 0);

        std::fs::create_dir(folder.join("widgets/tests")).unwrap();
        std::fs::write(folder.join("widgets/tests/index.tsx"), "export default 1;").unwrap();
        std::fs::write(
            folder.join("views.json"),
            r#"{ "views": { "a": { "layout": "./widgets/tests" } } }"#,
        )
        .unwrap();
        until(start, 3).await;

        assert_eq!(h.rescans(), 1, "`.omfp/` is not in the fingerprint");
        let (manifest, widgets) =
            log.with_state(|views| (views.manifest.clone(), views.widgets.clone()));
        assert!(manifest.is_some());
        assert_eq!(widgets.len(), 1);
        assert_eq!(widgets[0].entry.as_deref(), Some("index.tsx"));
        let version = widgets[0].version.clone();

        std::fs::write(folder.join("widgets/tests/index.tsx"), "export default 22;").unwrap();
        until(start, 5).await;
        assert_ne!(
            log.with_state(|views| views.widgets[0].version.clone()),
            version
        );
    }
}
