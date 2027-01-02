//! ENV-083, ENV-084, ENV-086, ENV-087. Seal a Nix app once. Home Manager never writes inside a sealed copy.
use std::{
    env, fs,
    io::{self, Error, ErrorKind},
    os::unix::fs::MetadataExt,
    path::Path,
    process::Command,
};

fn run(command: &mut Command) -> io::Result<()> {
    let name = command.get_program().to_string_lossy().into_owned();
    let status = command
        .status()
        .map_err(|e| Error::new(e.kind(), format!("Could not start {name} to prepare the app ({e})")))?;
    if status.success() {
        Ok(())
    } else {
        Err(Error::other(format!(
            "{name} could not prepare the app ({status}). Check its installation and the package."
        )))
    }
}

// Code signing rejects links leaving the bundle. Copy just the two wrappers and the shell that Electron loads.
fn seal(package: &Path, daemon: &Path) -> io::Result<()> {
    let app = package.join("Applications/omfp.app");
    let contents = app.join("Contents");
    let root = contents.join("Resources/omfp");
    let ui = root.join("ui");
    fs::create_dir_all(ui.join("packages"))?;
    fs::create_dir(root.join("bin"))?;
    for name in ["bin/omfp", "bin/omfp-daemon"] {
        fs::copy(package.join(name), root.join(name))?;
    }
    let from = daemon.join("lib/omfp/ui");
    fs::copy(from.join("package.json"), ui.join("package.json"))?;
    run(Command::new("cp")
        .arg("-R")
        .arg(from.join("packages/desktop"))
        .arg(ui.join("packages")))?;
    for item in fs::read_dir(contents.join("Frameworks"))? {
        let path = item?.path();
        if path.extension().is_some_and(|ext| ext == "app") {
            let name = path.file_stem().and_then(|s| s.to_str()).ok_or_else(|| {
                Error::other("An Electron helper needs a readable executable name to sign the app.")
            })?;
            run(Command::new("PlistBuddy")
                .arg("-c")
                .arg(format!("Add :CFBundleExecutable string {name}"))
                .arg(path.join("Contents/Info.plist")))?;
        }
    }
    run(Command::new("rcodesign")
        .args(["--config-file", "/dev/null", "sign"])
        .arg(&app))?;
    if !contents.join("_CodeSignature/CodeResources").is_file() {
        return Err(Error::other(
            "Signing left no resource seal for omfp.app. Check rcodesign and the Electron bundle.",
        ));
    }
    Ok(())
}

fn clear(path: &Path) -> io::Result<()> {
    // A copy cut short keeps the store's read-only folders.
    if path.symlink_metadata().is_ok_and(|found| found.is_dir()) {
        run(Command::new("chmod").args(["-R", "u+w"]).arg(path))?;
    }
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

// macOS identifies a running process by its executable's path. Once that file is deleted, the system refuses every
// request to control the app through Accessibility, so window managers can no longer move its windows.
const LSOF: &str = if cfg!(target_os = "macos") { "/usr/sbin/lsof" } else { "lsof" };

fn in_use(app: &Path) -> io::Result<bool> {
    let found = Command::new(LSOF)
        .args(["-t", "+D"])
        .arg(app)
        .output()
        .map_err(|e| Error::new(e.kind(), format!("Could not start {LSOF} ({e})")))?;
    if !matches!(found.status.code(), Some(0 | 1)) {
        return Err(Error::other(format!("{LSOF} ended with {}", found.status)));
    }
    // lsof exits with 1 both when nothing has the files open and when it fails. Only a failure explains itself.
    if found.stdout.is_empty() && !found.stderr.is_empty() {
        return Err(Error::other(String::from_utf8_lossy(&found.stderr).trim().to_owned()));
    }
    Ok(!found.stdout.is_empty())
}

// Delete the replaced copies that no process runs from. The rest wait for a later activation.
fn sweep(state: &Path) -> io::Result<()> {
    for file in fs::read_dir(state)? {
        let item = file?;
        if !item.file_name().as_encoded_bytes().starts_with(b"old") || !item.file_type()?.is_dir() {
            continue;
        }
        let path = item.path();
        match in_use(&path) {
            Ok(false) => clear(&path)?,
            Ok(true) => eprintln!("omfp is still running from its previous version. Quit and reopen it to update."),
            Err(e) => eprintln!(
                "Could not tell whether omfp still runs from {} ({e}). Keeping it until the next activation.",
                path.display()
            ),
        }
    }
    Ok(())
}

// A hard link beside the copy identifies the exact file we installed even after the store collects its source.
// A manual copy has a different inode, even if its contents or version are the same.
fn install(package: &Path, apps: &Path) -> io::Result<()> {
    let src = package.join("Applications/omfp.app");
    if !src.try_exists()? {
        return Ok(());
    }
    let dest = apps.join("omfp.app");
    let state = apps.join(".omfp-install");
    fs::create_dir_all(&state)?;
    if !state.symlink_metadata()?.is_dir() {
        return Err(Error::other(
            "The app receipts need a local directory. Check .omfp-install before retrying.",
        ));
    }
    let lock = fs::File::open(&state)?;
    lock.lock()?;
    let key = package
        .file_name()
        .ok_or_else(|| Error::other("A Nix package name is required to identify the installed app."))?;
    let mut name = std::ffi::OsString::from("installed-");
    name.push(key);
    let stamp = state.join(name);
    let new = state.join("new");
    let info = "Contents/Info.plist";
    let original = match dest.symlink_metadata() {
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let present = original.is_some();
    // The inode tells apart the copies that running apps still hold.
    let old = state.join(format!("old-{}", original.as_ref().map_or(0, MetadataExt::ino)));
    let manifest = original
        .as_ref()
        .filter(|m| m.is_dir())
        .and_then(|_| dest.join(info).symlink_metadata().ok());
    let mut owned = false;
    let mut stamps = Vec::new();
    for file in fs::read_dir(&state)? {
        let item = file?;
        if !item.file_name().as_encoded_bytes().starts_with(b"installed-") || !item.file_type()?.is_file() {
            continue;
        }
        let receipt = item.metadata()?;
        if manifest
            .as_ref()
            .is_some_and(|m| m.is_file() && m.dev() == receipt.dev() && m.ino() == receipt.ino())
        {
            if item.path() == stamp {
                return sweep(&state);
            }
            owned = true;
        }
        stamps.push(item.path());
    }
    let legacy = dest
        .join("Contents/Resources/copied-from")
        .read_link()
        .is_ok_and(|src| src.starts_with("/nix/store") && src.ends_with("Applications/omfp.app"));
    if present && !owned && (dest.is_symlink() || !legacy) {
        eprintln!("omfp.app was not installed by Home Manager, leaving it as it is.");
        return Ok(());
    }
    clear(&new)?;
    run(Command::new("cp").arg("-R").arg(src).arg(&new))?;
    run(Command::new("chmod").args(["-R", "u+w"]).arg(&new))?;
    let candidate = new.join(info).symlink_metadata().map_err(|e| {
        Error::new(
            e.kind(),
            format!("Could not read the new Info.plist ({e}). The existing app is unchanged. Check the package."),
        )
    })?;
    if !candidate.is_file() {
        return Err(Error::other(
            "The new bundle lacks a regular Info.plist. The existing app is unchanged. Check the package.",
        ));
    }
    if stamps.contains(&stamp) {
        fs::remove_file(&stamp)?;
    }
    fs::hard_link(new.join(info), &stamp)?;
    let publish = || {
        if let Some(before) = &original {
            let moved = old.symlink_metadata()?;
            let still_owned = manifest.as_ref().is_some_and(|prior| {
                old.join(info)
                    .symlink_metadata()
                    .is_ok_and(|now| (prior.dev(), prior.ino()) == (now.dev(), now.ino()))
            });
            if (!legacy && !still_owned) || (before.dev(), before.ino()) != (moved.dev(), moved.ino()) {
                return Err(Error::other(
                    "The installed app changed during activation. Keep it and retry with Home Manager.",
                ));
            }
        }
        fs::rename(&new, &dest)
    };
    if present {
        clear(&old)?;
        fs::rename(&dest, &old)?;
    }
    if let Err(primary) = publish() {
        if present {
            fs::rename(&old, &dest).map_err(|cleanup| Error::other(format!(
                "Installing failed ({primary}) and restoring the previous app failed ({cleanup}). Check {} before retrying.", old.display()
            )))?;
        }
        return Err(primary);
    }
    for file in stamps {
        if file != stamp {
            fs::remove_file(file)?;
        }
    }
    sweep(&state)
}

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let operation = match &args[..] {
        [op, pkg, from] if op == "seal" => seal(Path::new(pkg), Path::new(from)),
        [op, pkg, to] if op == "install" => install(Path::new(pkg), Path::new(to)),
        _ => {
            return Err(Error::other(
                "Expected seal PACKAGE DAEMON or install PACKAGE APPLICATIONS. No app changed.",
            ))
        }
    };
    operation.map_err(|e| Error::new(e.kind(), format!(
        "Could not finish {} for omfp.app ({e}). Check the package, destination and permissions before retrying.", args[0].to_string_lossy()
    )))
}
