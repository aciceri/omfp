//! ENV-084, ENV-086, ENV-087. Run the exact activation program in the Nix build directory on Linux and macOS.
use std::{
    env, fs,
    io::{self, BufRead, BufReader},
    os::unix::fs::{symlink, PermissionsExt},
    path::Path,
    process::{Command, Stdio},
};

fn main() -> io::Result<()> {
    // Stands in for the running app: a copy of this program inside the bundle, alive until its input closes.
    if env::args_os().nth(1).is_some_and(|arg| arg == "run") {
        println!("running");
        io::copy(&mut io::stdin(), &mut io::sink())?;
        return Ok(());
    }
    let helper = env::args_os()
        .nth(1)
        .ok_or_else(|| io::Error::other("Pass the Home Manager activation binary to test."))?;
    let root = env::current_dir()?.join("test installations");
    fs::create_dir(&root)?;
    let apps = root.join("home/Applications");
    let app = apps.join("omfp.app");
    let info = app.join("Contents/Info.plist");
    let create = |name: &str| -> io::Result<_> {
        let package = root.join(name);
        let contents = package.join("Applications/omfp.app/Contents");
        fs::create_dir_all(contents.join("Resources"))?;
        fs::write(contents.join("Info.plist"), name)?;
        Ok(package)
    };
    let activate = |package: &Path| -> io::Result<_> {
        let result = Command::new(&helper).arg("install").arg(package).arg(&apps).output()?;
        let warnings = String::from_utf8_lossy(&result.stderr).into_owned();
        assert!(
            result.status.success(),
            "Activation failed with {}. {warnings}",
            result.status
        );
        Ok(warnings)
    };
    let first = create("first")?;
    let second = create("second")?;
    assert!(activate(&root.join("headless"))?.is_empty());
    assert!(!apps.exists());
    assert!(activate(&first)?.is_empty());
    assert_eq!(fs::read_to_string(&info)?, "first");
    assert!(!info.metadata()?.permissions().readonly());
    assert_eq!(
        app.join("Contents/Resources").read_dir()?.count(),
        0,
        "Activation changed a signed resource"
    );
    fs::write(app.join("untouched"), "")?;
    assert!(activate(&first)?.is_empty());
    assert!(app.join("untouched").exists());
    let state = apps.join(".omfp-install");
    // What an activation cut short while copying leaves: the store's read-only folders.
    let cut = state.join("new/Contents");
    fs::create_dir_all(&cut)?;
    fs::write(cut.join("Info.plist"), "cut")?;
    fs::set_permissions(&cut, fs::Permissions::from_mode(0o555))?;
    fs::create_dir(state.join("old"))?;
    fs::write(state.join("unrelated"), "keep")?;
    assert!(activate(&second)?.is_empty());
    assert_eq!(fs::read_to_string(&info)?, "second");
    assert!(!app.join("untouched").exists());
    assert_eq!(fs::read_to_string(state.join("unrelated"))?, "keep");
    assert_eq!(state.read_dir()?.count(), 2);
    // An update keeps the copy that a running app came from, and a later activation removes it once the app has quit.
    let executable = app.join("Contents/omfp");
    fs::copy(env::current_exe()?, &executable)?;
    let mut running = Command::new(&executable)
        .arg("run")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    // macOS kills a program whose file moves before it has started.
    let output = running.stdout.take().ok_or_else(|| io::Error::other("The stand-in app has no output."))?;
    let mut ready = String::new();
    BufReader::new(output).read_line(&mut ready)?;
    assert_eq!(ready, "running\n");
    let kept = || -> io::Result<Vec<_>> {
        let mut found = Vec::new();
        for item in state.read_dir()? {
            let path = item?.path();
            if path.join("Contents/omfp").exists() {
                found.push(path);
            }
        }
        Ok(found)
    };
    let third = create("third")?;
    assert!(activate(&third)?.contains("Quit and reopen it"));
    assert_eq!(fs::read_to_string(&info)?, "third");
    assert_eq!(kept()?.len(), 1, "An update deleted the app that is running");
    assert!(activate(&second)?.contains("Quit and reopen it"));
    assert_eq!(fs::read_to_string(&info)?, "second");
    assert_eq!(kept()?.len(), 1, "A second update deleted the app that is running");
    drop(running.stdin.take());
    assert!(running.wait()?.success());
    assert!(activate(&second)?.is_empty());
    assert!(kept()?.is_empty(), "A replaced app stayed after it quit");
    assert_eq!(state.read_dir()?.count(), 2);
    let broken = create("broken")?;
    fs::remove_file(broken.join("Applications/omfp.app/Contents/Info.plist"))?;
    let failure = Command::new(&helper).arg("install").arg(&broken).arg(&apps).output()?;
    assert!(!failure.status.success());
    assert!(String::from_utf8_lossy(&failure.stderr).contains("Info.plist"));
    assert_eq!(
        fs::read_to_string(&info)?,
        "second",
        "A bad candidate replaced a working installation"
    );
    // A user replaced the app with another copy of exactly the same version.
    fs::remove_file(&info)?;
    fs::write(&info, "second")?;
    assert!(activate(&first)?.contains("leaving it as it is"));
    assert_eq!(fs::read_to_string(&info)?, "second");
    let manual = root.join("manual.app");
    symlink("somewhere", app.join("Contents/Resources/copied-from"))?;
    assert!(activate(&first)?.contains("leaving it as it is"));
    fs::rename(&app, &manual)?;
    symlink(&manual, &app)?;
    assert!(activate(&first)?.contains("leaving it as it is"));
    assert!(app.is_symlink());
    assert_eq!(fs::read_to_string(&info)?, "second");
    Ok(())
}
