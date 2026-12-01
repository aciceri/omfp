//! Example values shared by the golden tests. Ids are fixed ULID-shaped strings so snapshots stay stable.

use omfp_core::ProcessState;
use omfp_protocol::{
    BuiltinTheme, CreatedBy, Density, FontSettings, JobCounts, KeymapEntry, KeymapMode, LiveVoice,
    Motion, NotificationMode, Provenance, RecentThreads, Settings, Skin, Theme, ThreadSummary,
    TitleSource, UiSettings, Workspace, WorkspaceFolder,
};

pub const WORKSPACE_ID: &str = "01JD8X3Q4T9V2W6Y5Z7A1B3C5E";
pub const OTHER_WORKSPACE_ID: &str = "01JD8X3Q4T9V2W6Y5Z7A1B3C7G";
pub const THREAD_ID: &str = "01JD8X3Q4T9V2W6Y5Z7A1B3C4D";
/// 2026-11-10T00:00:00Z in Unix milliseconds.
pub const CREATED_AT: i64 = 1_794_268_800_000;

pub fn user_provenance() -> Provenance {
    Provenance {
        created_by: CreatedBy::User,
        client: Some("omfp/web".to_owned()),
    }
}

pub fn workspace() -> Workspace {
    Workspace {
        id: WORKSPACE_ID.to_owned(),
        name: "checkout-v2".to_owned(),
        path: "/home/dev/omfp/workspaces/checkout-v2".to_owned(),
        folders: vec![
            WorkspaceFolder {
                name: "backend".to_owned(),
                path: "/home/dev/omfp/workspaces/checkout-v2/backend".to_owned(),
                target: Some("/home/dev/src/shop-backend".to_owned()),
            },
            WorkspaceFolder {
                name: "shop-frontend".to_owned(),
                path: "/home/dev/omfp/workspaces/checkout-v2/shop-frontend".to_owned(),
                target: None,
            },
        ],
        thread_ids: vec![THREAD_ID.to_owned()],
        provenance: user_provenance(),
        created_at: CREATED_AT,
        position: 0,
        jobs: Some(JobCounts {
            total: 3,
            manual: 1,
            schedule: 1,
            service: 1,
            running: 1,
            failing: 1,
            error: false,
        }),
    }
}

/// A workspace an agent made, holding a link to the repository [`workspace`] links too.
pub fn root_workspace() -> Workspace {
    Workspace {
        id: OTHER_WORKSPACE_ID.to_owned(),
        name: "scratch".to_owned(),
        path: "/home/dev/omfp/workspaces/scratch".to_owned(),
        folders: vec![WorkspaceFolder {
            name: "shop-backend".to_owned(),
            path: "/home/dev/omfp/workspaces/scratch/shop-backend".to_owned(),
            target: Some("/home/dev/src/shop-backend".to_owned()),
        }],
        thread_ids: Vec::new(),
        provenance: Provenance {
            created_by: CreatedBy::Thread {
                thread_id: THREAD_ID.to_owned(),
            },
            client: Some("omfp-agent".to_owned()),
        },
        created_at: CREATED_AT,
        position: 1,
        jobs: None,
    }
}

pub fn thread() -> ThreadSummary {
    ThreadSummary {
        id: THREAD_ID.to_owned(),
        title: "Checkout v2".to_owned(),
        title_source: TitleSource::Generated,
        workspace_id: WORKSPACE_ID.to_owned(),
        process: ProcessState::Stopped,
        settled: true,
        needs_attention: false,
        restart_pending: Vec::new(),
        interrupted_at: None,
        provenance: user_provenance(),
        created_at: CREATED_AT,
        updated_at: CREATED_AT + 60_000,
        archived_at: None,
        position: 0,
        forked_from: None,
    }
}

/// A user theme (DMN-075), as `theme.set` takes it and the `index` topic carries it.
pub fn theme() -> Theme {
    Theme {
        css: Some(":root { --omfp-primary: #6750a4; }".to_owned()),
    }
}

/// UI settings of a config file (DMN-009, UI-097): every `[ui]` value and one binding per mode.
pub fn settings() -> Settings {
    Settings {
        daemon: None,
        ui: UiSettings {
            density: Some(Density::Normal),
            font_size: Some(18),
            motion: Some(Motion::Reduced),
            notifications: Some(NotificationMode::Always),
            fonts: Some(FontSettings {
                prose: Some("Literata, serif".to_owned()),
                ui: None,
                code: Some("\"JetBrains Mono\", monospace".to_owned()),
            }),
            theme: Some(BuiltinTheme::RosePine),
            show_xdev_notices: Some(true),
            skin: Some(Skin::Boring),
            recent_threads: Some(RecentThreads::Count(30)),
            live_voice: Some(LiveVoice::Maple),
        },
        keymap: vec![
            KeymapEntry {
                mode: KeymapMode::Normal,
                keys: "Space t".to_owned(),
                command: "theme.set".to_owned(),
            },
            KeymapEntry {
                mode: KeymapMode::Insert,
                keys: "Ctrl-j".to_owned(),
                command: String::new(),
            },
        ],
        error: None,
    }
}
