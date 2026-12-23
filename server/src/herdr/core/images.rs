// Images programs show in a herdr-core terminal with the kitty graphics protocol, as Claude Code does:
// a PNG is sent once, then drawn by cells that hold U+10EEEE (a placeholder) with the image's id as their
// colour. herdr-core's first paint has those cells but not the images, and the program never sends one
// again, so Briardr keeps the images of each terminal as they go by: for a device that opens the terminal
// later, and across Briardr's own restarts. The browser gets an image over HTTP and draws it over its cells
// (`web/src/terminal/images.ts`), so the stream it gets has no image data.
//
// Files are `<dir>/<terminal>/<id>-<cols>x<rows>-<version>.png`, private to the user, and go with their
// terminal.
use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::uploads::{png_size, write_then_rename, MAX_IMAGE_BYTES};

/// What one terminal keeps; the oldest images go first.
const MAX_IMAGES: usize = 200;
const MAX_TERMINAL_BYTES: u64 = 64 * 1024 * 1024;
const CHANGES: usize = 64;

/// One image a terminal can show: placeholder cells name it by `id`, and it fills `cols`×`rows` of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(rename = "TerminalImage"))]
pub struct Image {
    pub id: u32,
    pub cols: u16,
    pub rows: u16,
    /// Names its bytes (`GET /api/streams/:id/images/:version`): a program may use an id again.
    pub version: String,
}

/// Columns and rows.
type Cells = (u16, u16);

/// What a finished graphics command changes.
#[derive(Debug, PartialEq, Eq)]
enum Change {
    Sent {
        id: u32,
        size: Option<Cells>,
        png: Vec<u8>,
    },
    Placed {
        id: u32,
        size: Cells,
    },
}

/// An image being sent.
#[derive(Debug)]
struct Pending {
    id: u32,
    size: Option<Cells>,
    base64: Vec<u8>,
}

/// Reads one stream's graphics commands: an image comes in several.
#[derive(Debug, Default)]
pub struct Reader {
    pending: Option<Pending>,
}

impl Reader {
    /// Reads one command (what's between `ESC _ G` and `ESC \`). Only what placeholders can show is
    /// taken: PNGs sent in the stream, with an id.
    fn read(&mut self, command: &[u8]) -> Option<Change> {
        let split = command.iter().position(|b| *b == b';');
        let (control, payload) = match split {
            Some(i) => (&command[..i], &command[i + 1..]),
            None => (command, &[][..]),
        };
        let keys: HashMap<&str, &str> = std::str::from_utf8(control)
            .ok()?
            .split(',')
            .filter_map(|kv| kv.split_once('='))
            .collect();
        let number = |k: &str| keys.get(k).and_then(|v| v.parse::<u32>().ok());
        let more = number("m") == Some(1);
        // The chunks after an image's first carry only `m` (and `q`).
        if !["a", "i", "f"].iter().any(|k| keys.contains_key(k)) {
            self.pending.as_mut()?.base64.extend_from_slice(payload);
        } else {
            self.pending = None;
            let id = number("i").filter(|id| *id != 0)?;
            let cells = |k: &str| {
                number(k)
                    .and_then(|n| u16::try_from(n).ok())
                    .filter(|n| *n > 0)
            };
            let size = cells("c").zip(cells("r"));
            let placeholders = number("U") == Some(1);
            match keys.get("a").copied().unwrap_or("t") {
                "p" if placeholders => return Some(Change::Placed { id, size: size? }),
                "t" => {}
                "T" if placeholders => {}
                _ => return None,
            }
            let direct = keys.get("t").is_none_or(|t| *t == "d");
            if number("f") != Some(100) || !direct || keys.contains_key("o") {
                return None;
            }
            let base64 = payload.to_vec();
            self.pending = Some(Pending { id, size, base64 });
        }
        // Base64 is a third longer than what it holds.
        if self.pending.as_ref()?.base64.len() as u64 > MAX_IMAGE_BYTES / 3 * 4 {
            self.pending = None;
        }
        if more {
            return None;
        }
        let Pending { id, size, base64 } = self.pending.take()?;
        let png = STANDARD.decode(base64).ok()?;
        png_size(&png)?;
        Some(Change::Sent { id, size, png })
    }
}

struct Kept {
    image: Image,
    bytes: u64,
}

/// A terminal's name on disk: its address, and when it was made, as another core counts from t1 again.
fn key(address: &str, created_ms: u64) -> String {
    let name: String = address
        .chars()
        .map(|c| match c {
            '/' => '~',
            c if c.is_ascii_alphanumeric() || c == '-' => c,
            _ => '_',
        })
        .collect();
    format!("{name}.{created_ms}")
}

/// The machine in a key ("" for this computer).
fn machine(key: &str) -> &str {
    key.split_once('~').map_or("", |(m, _)| m)
}

pub struct Images {
    dir: PathBuf,
    /// Oldest first, by terminal.
    kept: Mutex<HashMap<String, Vec<Kept>>>,
    changes: broadcast::Sender<(String, Image)>,
}

impl Images {
    /// The images kept in `dir`, which is made when there is one to keep.
    pub fn open(dir: PathBuf) -> Self {
        let kept = read_dir(&dir)
            .into_iter()
            .filter_map(|(name, path)| Some((name, load(&path)?)))
            .collect();
        Images {
            dir,
            kept: Mutex::new(kept),
            changes: broadcast::channel(CHANGES).0,
        }
    }

    pub fn of(self: &Arc<Self>, address: &str, created_ms: u64) -> TerminalImages {
        TerminalImages {
            all: self.clone(),
            key: key(address, created_ms),
        }
    }

    /// Drops the images of terminals that ended; `live` are the ones that run, by address and creation.
    /// A machine that can't be reached shows none, so its images stay until it shows one again.
    pub fn retain<'a>(&self, live: impl Iterator<Item = (&'a str, u64)>) {
        let live: HashSet<String> = live.map(|(a, ms)| key(a, ms)).collect();
        let reached: HashSet<&str> = live
            .iter()
            .map(|k| machine(k))
            .chain(std::iter::once(""))
            .collect();
        self.lock().retain(|k, _| {
            let keep = live.contains(k) || !reached.contains(machine(k));
            if !keep {
                let _ = fs::remove_dir_all(self.dir.join(k));
            }
            keep
        });
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Vec<Kept>>> {
        self.kept.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// One terminal's images.
#[derive(Clone)]
pub struct TerminalImages {
    all: Arc<Images>,
    key: String,
}

impl TerminalImages {
    /// Applies one graphics command of the terminal's output. Several streams of a terminal may each
    /// bring the same one: only the first changes anything.
    pub fn read(&self, reader: &mut Reader, command: &[u8]) {
        let changed = match reader.read(command) {
            Some(Change::Sent { id, size, png }) => self.keep(id, size, &png),
            Some(Change::Placed { id, size }) => self.place(id, size),
            None => None,
        };
        if let Some(image) = changed {
            let _ = self.all.changes.send((self.key.clone(), image));
        }
    }

    pub fn list(&self) -> Vec<Image> {
        self.all
            .lock()
            .get(&self.key)
            .map(|l| l.iter().map(|k| k.image.clone()).collect())
            .unwrap_or_default()
    }

    /// The file with the bytes `version` names.
    pub fn file(&self, version: &str) -> Option<PathBuf> {
        let kept = self.all.lock();
        let found = kept
            .get(&self.key)?
            .iter()
            .find(|k| k.image.version == version)?;
        Some(self.path(&found.image))
    }

    pub fn changes(&self) -> Changes {
        Changes {
            images: self.clone(),
            rx: self.all.changes.subscribe(),
        }
    }

    fn path(&self, image: &Image) -> PathBuf {
        self.all.dir.join(&self.key).join(file_name(image))
    }

    fn keep(&self, id: u32, size: Option<Cells>, png: &[u8]) -> Option<Image> {
        let mut version = hex::encode(Sha256::digest(png));
        version.truncate(16);
        let mut all = self.all.lock();
        let list = all.entry(self.key.clone()).or_default();
        let old = list.iter().position(|k| k.image.id == id);
        let (cols, rows) = size.unwrap_or((0, 0)); // placed by a later command
        let image = Image {
            id,
            cols,
            rows,
            version,
        };
        if let Some(i) = old {
            if list[i].image.version == image.version {
                drop(all);
                return self.place(id, size?);
            }
        }
        let path = self.path(&image);
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path.parent()?)
            .ok()?;
        let partial = path.with_extension("partial");
        if write_then_rename(&partial, &path, png).is_err() {
            let _ = fs::remove_file(&partial);
            return None;
        }
        if let Some(i) = old {
            let _ = fs::remove_file(self.path(&list.remove(i).image));
        }
        list.push(Kept {
            image: image.clone(),
            bytes: png.len() as u64,
        });
        let mut bytes: u64 = list.iter().map(|k| k.bytes).sum();
        while list.len() > MAX_IMAGES || (bytes > MAX_TERMINAL_BYTES && list.len() > 1) {
            let gone = list.remove(0);
            bytes -= gone.bytes;
            let _ = fs::remove_file(self.path(&gone.image));
        }
        Some(image)
    }

    /// The program shows an image it sent in another number of cells (after a resize, say).
    fn place(&self, id: u32, (cols, rows): Cells) -> Option<Image> {
        let mut all = self.all.lock();
        let kept = all
            .get_mut(&self.key)?
            .iter_mut()
            .find(|k| k.image.id == id)?;
        if (kept.image.cols, kept.image.rows) == (cols, rows) {
            return None;
        }
        let next = Image {
            cols,
            rows,
            ..kept.image.clone()
        };
        fs::rename(self.path(&kept.image), self.path(&next)).ok()?;
        kept.image = next.clone();
        Some(next)
    }
}

/// A terminal's images as they change.
pub struct Changes {
    images: TerminalImages,
    rx: broadcast::Receiver<(String, Image)>,
}

impl Changes {
    /// The images that changed: one, or all of them after changes were missed. Never ends.
    pub async fn next(&mut self) -> Vec<Image> {
        loop {
            match self.rx.recv().await {
                Ok((key, image)) if key == self.images.key => return vec![image],
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => return self.images.list(),
                Err(broadcast::error::RecvError::Closed) => std::future::pending().await,
            }
        }
    }
}

fn file_name(i: &Image) -> String {
    format!("{}-{}x{}-{}.png", i.id, i.cols, i.rows, i.version)
}

fn parse_file_name(name: &str) -> Option<Image> {
    let mut parts = name.strip_suffix(".png")?.splitn(3, '-');
    let id = parts.next()?.parse().ok()?;
    let (cols, rows) = parts.next()?.split_once('x')?;
    Some(Image {
        id,
        cols: cols.parse().ok()?,
        rows: rows.parse().ok()?,
        version: parts.next()?.to_string(),
    })
}

fn read_dir(dir: &Path) -> Vec<(String, PathBuf)> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e.path())))
        .collect()
}

/// One terminal's kept images, oldest first; None when `dir` isn't a folder with any.
fn load(dir: &Path) -> Option<Vec<Kept>> {
    let mut found: Vec<_> = read_dir(dir)
        .into_iter()
        .filter_map(|(name, path)| {
            let meta = fs::metadata(path).ok()?;
            let image = parse_file_name(&name)?;
            let bytes = meta.len();
            Some((meta.modified().ok()?, Kept { image, bytes }))
        })
        .collect();
    found.sort_by_key(|(at, k)| (*at, k.image.id));
    (!found.is_empty()).then(|| found.into_iter().map(|(_, k)| k).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::Scratch;

    /// A PNG header is all the store looks at; `n` makes the bytes differ.
    fn png(n: u8) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x01".to_vec();
        b.extend([8, 6, 0, 0, n, n]);
        b
    }

    fn b64(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }

    fn show(images: &TerminalImages, commands: &[String]) {
        let mut reader = Reader::default();
        for c in commands {
            images.read(&mut reader, c.as_bytes());
        }
    }

    fn sent(id: u32, n: u8) -> String {
        format!("a=T,U=1,q=2,f=100,i={id},c=17,r=8,p=1;{}", b64(&png(n)))
    }

    #[test]
    fn an_image_comes_in_chunks_as_claude_code_sends_it() {
        let mut r = Reader::default();
        let data = b64(&png(1));
        let (a, b) = data.split_at(16);
        let (b, c) = b.split_at(8);
        let first = format!("a=T,U=1,q=2,f=100,i=5888313,c=17,r=8,p=1,m=1;{a}");
        assert_eq!(r.read(first.as_bytes()), None);
        assert_eq!(r.read(format!("m=1,q=2;{b}").as_bytes()), None);
        assert_eq!(
            r.read(format!("m=0,q=2;{c}").as_bytes()),
            Some(Change::Sent {
                id: 5888313,
                size: Some((17, 8)),
                png: png(1)
            })
        );
        assert_eq!(
            r.read(b"a=p,U=1,q=2,i=5888313,c=12,r=6,p=1"),
            Some(Change::Placed {
                id: 5888313,
                size: (12, 6)
            })
        );
    }

    #[test]
    fn what_placeholders_cant_show_is_left_out() {
        let mut r = Reader::default();
        let data = b64(&png(1));
        for control in [
            "a=q,i=31,s=1,v=1,f=24",
            "a=T,f=100,i=1",         // drawn at the cursor
            "a=t,f=100",             // no id
            "a=t,f=100,t=f,i=1",     // a path, which Briardr doesn't open
            "a=t,f=32,s=1,v=1,i=1",  // pixels
            "a=T,U=1,f=100,i=1,o=z", // compressed
            "a=d,d=I,i=1",
            "m=0", // the end of an image whose start wasn't seen
        ] {
            assert_eq!(
                r.read(format!("{control};{data}").as_bytes()),
                None,
                "{control}"
            );
            assert!(r.pending.is_none(), "{control}");
        }
        assert_eq!(r.read(b"a=t,f=100,i=1;bm90IGEgcG5n"), None, "not a PNG");
        assert_eq!(r.read(b"a=t,f=100,i=1;%%%"), None, "not base64");
    }

    #[test]
    fn images_are_kept_for_a_restart_and_go_with_their_terminal() {
        let dir = Scratch::new("images");
        let root = dir.join("terminal-images");
        let all = Arc::new(Images::open(root.clone()));
        let t1 = all.of("t1", 5);
        show(&t1, &[sent(7, 1), "a=p,U=1,i=7,c=9,r=4".into()]);
        show(&all.of("mini/t1", 5), &[sent(7, 2)]);
        let list = t1.list();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].id, list[0].cols, list[0].rows), (7, 9, 4));
        assert_eq!(
            fs::read(t1.file(&list[0].version).unwrap()).unwrap(),
            png(1)
        );
        assert_eq!(t1.file("../../x"), None);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let again = Arc::new(Images::open(root.clone()));
        assert_eq!(again.of("t1", 5).list(), list);
        assert_eq!(
            again.of("t1", 6).list(),
            [],
            "another terminal called t1, from another core"
        );
        again.retain([("t2", 9)].into_iter());
        assert_eq!(again.of("t1", 5).list(), []);
        assert_eq!(
            again.of("mini/t1", 5).list().len(),
            1,
            "mini isn't reached, so its terminal may still run"
        );
        again.retain([("mini/t4", 9)].into_iter());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn an_id_used_again_is_a_new_version_and_the_same_image_twice_is_no_change() {
        let dir = Scratch::new("images-again");
        let all = Arc::new(Images::open(dir.join("i")));
        let t = all.of("t1", 1);
        let mut changes = t.changes();
        show(&all.of("t2", 1), &[sent(1, 9)]);
        show(&t, &[sent(1, 1), sent(1, 1), sent(1, 2)]);
        let (a, b) = (changes.next().await, changes.next().await);
        assert_ne!(a[0].version, b[0].version);
        assert_eq!(t.list(), b);
        assert!(changes.rx.try_recv().is_err());
        assert_eq!(t.file(&a[0].version), None);
        assert_eq!(fs::read_dir(dir.join("i/t1.1")).unwrap().count(), 1);

        let many: Vec<String> = (1..=MAX_IMAGES as u32 + 1).map(|i| sent(i, 3)).collect();
        show(&t, &many);
        let ids: Vec<u32> = t.list().iter().map(|i| i.id).collect();
        assert_eq!((ids.len(), ids[0]), (MAX_IMAGES, 2), "the oldest goes");
    }
}
