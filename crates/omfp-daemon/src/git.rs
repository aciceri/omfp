//! The `Git` port (ARC-012) and its implementation over the `git` CLI: the few read-only questions the file features
//! ask git (DMN-089, DMN-092, DMN-255, DMN-311). The daemon manages no repository and reports no git status (D-11).
//!
//! Calls are blocking; the server layer runs them on blocking tasks.

mod fake;

use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub use fake::FakeGit;

#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("{} is not in a git repository", .0.display())]
    NotARepository(PathBuf),
    #[error("git {command} failed: {stderr}")]
    Failed { command: String, stderr: String },
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T, E = GitError> = std::result::Result<T, E>;

/// The git operations the daemon needs.
pub trait Git: Send + Sync + std::fmt::Debug {
    /// Top-level directory of the working tree containing `dir`; `None` when `dir` is not inside a git repository.
    fn toplevel(&self, dir: &Path) -> Result<Option<PathBuf>>;

    /// The bytes of the file `path` (relative to `dir`, inside a working tree) at `HEAD` (DMN-089); `None` when
    /// `HEAD` does not have it as a file or there is no `HEAD` yet.
    fn show_head(&self, dir: &Path, path: &str) -> Result<Option<Vec<u8>>>;

    /// The files of the working tree at `dir` (relative to `dir`): tracked ones and untracked ones that are not
    /// ignored, as `git ls-files --cached --others --exclude-standard` lists them (DMN-092). Tracked files deleted from
    /// the working tree may be listed.
    fn list_files(&self, dir: &Path) -> Result<Vec<String>>;
}

/// [`Git`] over the `git` executable. Output is parsed in machine formats, so user configuration (colors, pagers,
/// path quoting) does not change the results.
#[derive(Debug, Clone)]
pub struct GitCli {
    program: PathBuf,
}

impl Default for GitCli {
    fn default() -> Self {
        Self::new("git")
    }
}

impl GitCli {
    #[must_use]
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
        }
    }

    fn command<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Command {
        let mut command = Command::new(&self.program);
        command
            .arg("-C")
            .arg(dir)
            .args(["-c", "core.quotepath=off", "-c", "color.ui=false"])
            .args(args)
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0");
        // On the host when the daemon runs in Flatpak (ENV-064).
        crate::flatpak::on_host(command)
    }

    fn output<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Result<Output> {
        Ok(self.command(dir, args).output()?)
    }

    /// Runs git and requires success; returns raw stdout.
    fn run<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Result<Vec<u8>> {
        let output = self.output(dir, args)?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(failed(args, &output))
        }
    }

    /// Runs git and requires success; returns stdout as text without the trailing newline.
    fn run_line<S: AsRef<OsStr>>(&self, dir: &Path, args: &[S]) -> Result<String> {
        let stdout = self.run(dir, args)?;
        let text = String::from_utf8_lossy(&stdout);
        Ok(text.strip_suffix('\n').unwrap_or(&text).to_owned())
    }
}

impl Git for GitCli {
    fn toplevel(&self, dir: &Path) -> Result<Option<PathBuf>> {
        if !dir.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("{} is not a directory", dir.display()),
            )
            .into());
        }
        let args = ["rev-parse", "--show-toplevel"];
        let output = self.output(dir, &args)?;
        if output.status.success() {
            Ok(Some(path_from_line(&output.stdout)))
        } else if String::from_utf8_lossy(&output.stderr).contains("not a git repository") {
            Ok(None)
        } else {
            Err(failed(&args, &output))
        }
    }

    fn show_head(&self, dir: &Path, path: &str) -> Result<Option<Vec<u8>>> {
        // `./` makes the path relative to `dir` rather than to the top of the working tree.
        let object = format!("HEAD:./{path}");
        let args = ["rev-parse", "--verify", "--quiet", object.as_str()];
        let output = self.output(dir, &args)?;
        let id = match output.status.code() {
            Some(0) => line(&output.stdout),
            Some(1) => return Ok(None),
            _ => return Err(failed(&args, &output)),
        };
        if self.run_line(dir, &["cat-file", "-t", id.as_str()])? != "blob" {
            return Ok(None);
        }
        self.run(dir, &["cat-file", "blob", id.as_str()]).map(Some)
    }

    fn list_files(&self, dir: &Path) -> Result<Vec<String>> {
        let stdout = self.run(
            dir,
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
        )?;
        let mut files: Vec<String> = split_nul(&stdout)
            // An untracked nested repository shows as its folder (`name/`).
            .filter(|path| !path.ends_with(b"/"))
            .map(|path| String::from_utf8_lossy(path).into_owned())
            .collect();
        // A conflicted file is listed once per stage.
        files.sort_unstable();
        files.dedup();
        Ok(files)
    }
}

fn failed<S: AsRef<OsStr>>(args: &[S], output: &Output) -> GitError {
    GitError::Failed {
        command: args
            .iter()
            .map(|arg| arg.as_ref().to_string_lossy())
            .collect::<Vec<_>>()
            .join(" "),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    }
}

fn line(stdout: &[u8]) -> String {
    String::from_utf8_lossy(stdout.strip_suffix(b"\n").unwrap_or(stdout)).into_owned()
}

fn path_from_line(stdout: &[u8]) -> PathBuf {
    PathBuf::from(OsStr::from_bytes(
        stdout.strip_suffix(b"\n").unwrap_or(stdout),
    ))
}

fn split_nul(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split(|&byte| byte == 0)
        .filter(|part| !part.is_empty())
}
