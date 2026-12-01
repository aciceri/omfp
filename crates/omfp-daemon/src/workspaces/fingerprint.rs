//! The cheap check of a watched workspace (DMN-023): file metadata only, so it can run every couple of seconds. A
//! scan runs only when the fingerprint changed.

use std::ffi::OsString;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// What the cheap check saw: the metadata (mtime, size, inode) of the folder and of its visible top-level entries
/// (the link itself and, followed, its target): everything a scan of its top-level folders reads (DMN-022).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fingerprint(u64);

/// The fingerprint of the workspace folder `folder` now; a missing folder has one too.
#[must_use]
pub fn fingerprint(folder: &Path) -> Fingerprint {
    let mut hasher = DefaultHasher::new();
    stamp(std::fs::metadata(folder)).hash(&mut hasher);
    let mut names: Vec<OsString> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .filter_map(|entry| Some(entry.ok()?.file_name()))
        // Hidden entries (`.git`, `.omp`, `.omfp`) are no folders of the workspace (DMN-022).
        .filter(|name| !name.as_encoded_bytes().starts_with(b"."))
        .collect();
    names.sort_unstable();
    let mut entry = folder.to_path_buf();
    for name in names {
        entry.push(&name);
        name.hash(&mut hasher);
        let own = std::fs::symlink_metadata(&entry);
        let is_link = own.as_ref().is_ok_and(|meta| meta.file_type().is_symlink());
        stamp(own).hash(&mut hasher);
        if is_link {
            stamp(std::fs::metadata(&entry)).hash(&mut hasher);
        }
        entry.pop();
    }
    Fingerprint(hasher.finish())
}

/// (mtime s, mtime ns, size, inode) of a path; `None` when it cannot be read.
fn stamp(meta: std::io::Result<std::fs::Metadata>) -> Option<(i64, i64, u64, u64)> {
    meta.ok()
        .map(|meta| (meta.mtime(), meta.mtime_nsec(), meta.size(), meta.ino()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    // spec: DMN-023
    #[test]
    fn the_fingerprint_changes_with_top_level_entries_and_link_targets_only() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("ws");
        let app = folder.join("app");
        write(&app.join("src/lib.rs"), "1");
        write(&folder.join(".omp/state"), "1");
        let linked = dir.path().join("src/lib");
        write(&linked.join("README.md"), "1");
        std::os::unix::fs::symlink(&linked, folder.join("lib")).unwrap();
        let mut seen = fingerprint(&folder);
        assert_eq!(fingerprint(&folder), seen);

        let mut changed = |what: &str, change: &dyn Fn()| {
            change();
            let now = fingerprint(&folder);
            assert_ne!(now, seen, "{what}");
            seen = now;
        };
        changed("new entry", &|| {
            std::fs::create_dir(folder.join("notes")).unwrap();
        });
        changed("an entry's own files", &|| {
            write(&app.join("Cargo.toml"), "1");
        });
        changed("a link's target", &|| write(&linked.join("NOTES.md"), "1"));
        changed("a link to elsewhere", &|| {
            std::fs::remove_file(folder.join("lib")).unwrap();
            std::os::unix::fs::symlink(dir.path().join("src"), folder.join("lib")).unwrap();
        });

        // Files below the top level of an entry and hidden entries are not checked (sizes change, so a coarse clock
        // does not hide the changes).
        write(&app.join("src/lib.rs"), "22");
        write(&folder.join(".omp/state"), "22");
        assert_eq!(fingerprint(&folder), seen);
    }
}
