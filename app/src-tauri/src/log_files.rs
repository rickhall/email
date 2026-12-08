//! The app's log files, kept within a size and an age while the app runs: `email.log` is moved
//! to `email.1.log` (and `.1` to `.2`, and so on) when the next line would take it past
//! `max_bytes`, at most `files` files are kept, and rotated ones older than `max_age` are
//! deleted at startup and once a day. A folder that can't be written (missing, read-only,
//! removed while running) loses only the file's copy: the log still goes to stderr.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// How often rotated logs are checked for age while the app runs.
const PRUNE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

pub struct RotatingFile {
    dir: PathBuf,
    /// The current log's name, e.g. `email.log`; rotated ones are `email.1.log`, `email.2.log`…
    name: String,
    max_bytes: u64,
    /// Files kept, the current one included.
    files: usize,
    max_age: Duration,
    file: Option<File>,
    len: u64,
    last_prune: SystemTime,
}

impl RotatingFile {
    /// Opens (or creates) `dir/name` to append to, after deleting rotated logs that are too old
    /// or too many. None if the folder or the file can't be made.
    pub fn open(dir: &Path, name: &str, max_bytes: u64, files: usize, max_age: Duration) -> Option<RotatingFile> {
        std::fs::create_dir_all(dir).ok()?;
        let mut log = RotatingFile {
            dir: dir.to_path_buf(),
            name: name.to_string(),
            max_bytes,
            files: files.max(1),
            max_age,
            file: None,
            len: 0,
            last_prune: SystemTime::now(),
        };
        log.prune();
        log.reopen().ok()?;
        Some(log)
    }

    /// The path of the current log (0) or of a rotated one (1, 2…).
    fn path(&self, n: usize) -> PathBuf {
        if n == 0 {
            return self.dir.join(&self.name);
        }
        let (stem, ext) = match self.name.rsplit_once('.') {
            Some((stem, ext)) => (stem, format!(".{ext}")),
            None => (self.name.as_str(), String::new()),
        };
        self.dir.join(format!("{stem}.{n}{ext}"))
    }

    /// The rotated logs in the folder, with their number, whatever the limit.
    fn rotated(&self) -> Vec<(usize, PathBuf)> {
        let (stem, ext) = self.name.rsplit_once('.').unwrap_or((&self.name, ""));
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return Vec::new() };
        entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let rest = name.strip_prefix(stem)?.strip_prefix('.')?;
                let n = if ext.is_empty() { rest } else { rest.strip_suffix(ext)?.strip_suffix('.')? };
                let n: usize = n.parse().ok().filter(|n| *n > 0)?;
                Some((n, e.path()))
            })
            .collect()
    }

    /// Deletes rotated logs past the number kept or older than `max_age`.
    fn prune(&mut self) {
        self.last_prune = SystemTime::now();
        for (n, path) in self.rotated() {
            let old = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > self.max_age);
            if n >= self.files || old {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    fn reopen(&mut self) -> io::Result<()> {
        self.file = None;
        let file = OpenOptions::new().create(true).append(true).open(self.path(0))?;
        self.len = file.metadata()?.len();
        self.file = Some(file);
        Ok(())
    }

    /// Moves each log up one number, the oldest one kept dropping off, and starts a new one.
    fn rotate(&mut self) -> io::Result<()> {
        self.file = None;
        if self.files > 1 {
            let _ = std::fs::remove_file(self.path(self.files - 1));
        }
        for n in (1..self.files - 1).rev() {
            let _ = std::fs::rename(self.path(n), self.path(n + 1));
        }
        if self.files > 1 {
            std::fs::rename(self.path(0), self.path(1))?;
        } else {
            std::fs::remove_file(self.path(0))?;
        }
        self.reopen()
    }
}

impl Write for RotatingFile {
    /// Writes one formatted line (tracing hands over a whole event at a time). Never fails: a
    /// line the file can't take is dropped, as stderr has it too.
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.last_prune.elapsed().map_or(true, |e| e > PRUNE_EVERY) {
            self.prune();
        }
        if self.file.is_some() && self.len > 0 && self.len + buf.len() as u64 > self.max_bytes {
            // Not moved (the folder went read-only?): go on appending rather than lose the log.
            if self.rotate().is_err() && self.file.is_none() {
                let _ = self.reopen();
            }
        }
        if self.file.is_none() || !self.path(0).exists() {
            // Never opened, or deleted under us: try again, else drop the line.
            let _ = self.reopen();
        }
        if let Some(file) = &mut self.file {
            if file.write_all(buf).is_ok() {
                self.len += buf.len() as u64;
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some(file) = &mut self.file {
            let _ = file.flush();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: Duration = Duration::from_secs(24 * 60 * 60);

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mail-app-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn read(dir: &Path, name: &str) -> String {
        std::fs::read_to_string(dir.join(name)).unwrap_or_default()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            std::fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    fn age(path: &Path, by: Duration) {
        let f = OpenOptions::new().append(true).open(path).unwrap();
        f.set_modified(SystemTime::now() - by).unwrap();
    }

    #[test]
    fn rotates_past_the_limit_and_keeps_n_files() {
        let dir = temp_dir("rotate");
        let mut log = RotatingFile::open(&dir, "email.log", 10, 3, 14 * DAY).unwrap();
        for line in ["aaaaaa\n", "bbbbbb\n", "cccccc\n", "dddddd\n"] {
            log.write_all(line.as_bytes()).unwrap();
        }
        // Each line takes the file past 10 bytes with the one before it: one line a file.
        assert_eq!(read(&dir, "email.log"), "dddddd\n");
        assert_eq!(read(&dir, "email.1.log"), "cccccc\n");
        assert_eq!(read(&dir, "email.2.log"), "bbbbbb\n");
        assert_eq!(files(&dir), ["email.1.log", "email.2.log", "email.log"], "the oldest dropped off");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lines_that_fit_stay_together_and_one_longer_than_the_limit_is_written_whole() {
        let dir = temp_dir("fit");
        let mut log = RotatingFile::open(&dir, "email.log", 10, 3, 14 * DAY).unwrap();
        log.write_all(b"abc\n").unwrap();
        log.write_all(b"def\n").unwrap();
        assert_eq!(files(&dir), ["email.log"]);
        log.write_all(b"a line longer than ten bytes\n").unwrap();
        assert_eq!(read(&dir, "email.1.log"), "abc\ndef\n");
        assert_eq!(read(&dir, "email.log"), "a line longer than ten bytes\n", "not split, not lost");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_file_kept_starts_it_again() {
        let dir = temp_dir("one");
        let mut log = RotatingFile::open(&dir, "email.log", 10, 1, 14 * DAY).unwrap();
        log.write_all(b"aaaaaa\n").unwrap();
        log.write_all(b"bbbbbb\n").unwrap();
        assert_eq!(files(&dir), ["email.log"]);
        assert_eq!(read(&dir, "email.log"), "bbbbbb\n");
        assert!(log.rotate().is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_to_the_existing_log_and_counts_its_size() {
        let dir = temp_dir("append");
        std::fs::write(dir.join("email.log"), "earlier\n").unwrap();
        let mut log = RotatingFile::open(&dir, "email.log", 10, 3, 14 * DAY).unwrap();
        log.write_all(b"now\n").unwrap();
        assert_eq!(read(&dir, "email.1.log"), "earlier\n", "8 bytes + 4 is past the limit");
        assert_eq!(read(&dir, "email.log"), "now\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deletes_old_and_extra_rotated_logs_at_startup() {
        let dir = temp_dir("prune");
        for name in ["email.log", "email.1.log", "email.2.log", "email.3.log", "email.7.log", "other.log", "email.x.log"] {
            std::fs::write(dir.join(name), "x\n").unwrap();
        }
        age(&dir.join("email.2.log"), 15 * DAY);
        age(&dir.join("email.log"), 30 * DAY);
        age(&dir.join("other.log"), 30 * DAY);
        RotatingFile::open(&dir, "email.log", 1000, 4, 14 * DAY).unwrap();
        // .2 too old, .7 past the four kept; the current log and other files are left alone.
        assert_eq!(files(&dir), ["email.1.log", "email.3.log", "email.log", "email.x.log", "other.log"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deletes_old_rotated_logs_once_a_day_while_running() {
        let dir = temp_dir("daily");
        std::fs::write(dir.join("email.1.log"), "x\n").unwrap();
        let mut log = RotatingFile::open(&dir, "email.log", 1000, 3, 14 * DAY).unwrap();
        age(&dir.join("email.1.log"), 15 * DAY);
        log.write_all(b"a\n").unwrap();
        assert!(dir.join("email.1.log").exists(), "not checked again within the day");
        log.last_prune = SystemTime::now() - PRUNE_EVERY - Duration::from_secs(1);
        log.write_all(b"b\n").unwrap();
        assert!(!dir.join("email.1.log").exists());
        assert_eq!(read(&dir, "email.log"), "a\nb\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_log_deleted_while_running_is_made_again() {
        let dir = temp_dir("deleted");
        let mut log = RotatingFile::open(&dir, "email.log", 1000, 3, 14 * DAY).unwrap();
        log.write_all(b"a\n").unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(log.write(b"lost\n").unwrap(), 5, "no error while the folder is gone");
        std::fs::create_dir_all(&dir).unwrap();
        log.write_all(b"b\n").unwrap();
        assert_eq!(read(&dir, "email.log"), "b\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_folder_that_cant_be_made_gives_no_file() {
        let dir = temp_dir("missing");
        let blocked = dir.join("a-file");
        std::fs::write(&blocked, "").unwrap();
        assert!(RotatingFile::open(&blocked.join("logs"), "email.log", 1000, 3, 14 * DAY).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_folder_keeps_appending_rather_than_losing_lines() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("readonly");
        let mut log = RotatingFile::open(&dir, "email.log", 10, 3, 14 * DAY).unwrap();
        log.write_all(b"aaaaaa\n").unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        log.write_all(b"bbbbbb\n").unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(read(&dir, "email.log"), "aaaaaa\nbbbbbb\n");
        assert_eq!(files(&dir), ["email.log"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
