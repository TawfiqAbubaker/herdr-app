use anyhow::{Context, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::{BufRead, BufReader, Seek, SeekFrom},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

#[derive(Default, Serialize, Deserialize)]
struct Thread {
    id: String,
    cwd: String,
    title: String,
    updated: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    guardian_review: bool,
    messages: Vec<Message>,
}

#[derive(Serialize, Deserialize)]
struct Message {
    id: String,
    user: bool,
    text: String,
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn add(thread: &mut Thread, id: &Value, user: bool, text: String) {
    let text = text.trim().replace("\r\n", "\n").replace('\0', "");
    if text.is_empty()
        || (user
            && (text.starts_with("<environment_context>")
                || text.starts_with("# AGENTS.md instructions for ")))
    {
        return;
    }
    thread.messages.push(Message {
        id: string(id).into(),
        user,
        text,
    });
}

fn content(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| matches!(string(&item["type"]), "text" | "input_text" | "output_text"))
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn rollout_line(thread: &mut Thread, line: &[u8]) {
    // Most records are tool calls or output. Borrow the payload and only decode supported records.
    #[derive(Deserialize)]
    struct Record<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        #[serde(borrow)]
        payload: &'a serde_json::value::RawValue,
    }
    let Ok(record) = serde_json::from_slice::<Record>(line) else {
        return;
    };
    if !matches!(record.kind, "session_meta" | "response_item") {
        return;
    }
    #[derive(Deserialize)]
    struct Item<'a> {
        #[serde(rename = "type", default)]
        kind: &'a str,
        #[serde(default)]
        role: &'a str,
    }
    if record.kind == "response_item"
        && !serde_json::from_str::<Item>(record.payload.get())
            .is_ok_and(|i| i.kind == "message" && matches!(i.role, "user" | "assistant"))
    {
        return;
    }
    let Ok(payload) = serde_json::from_str::<Value>(record.payload.get()) else {
        return;
    };
    if record.kind == "session_meta" && thread.id.is_empty() {
        thread.id = string(&payload["id"]).into();
        thread.cwd = string(&payload["cwd"]).into();
        thread.guardian_review = payload["thread_source"] == "guardian_review"
            || payload["source"]["subagent"]["other"] == "guardian";
    } else if record.kind == "response_item" {
        add(
            thread,
            &payload["id"],
            payload["role"] == "user",
            content(&payload["content"]),
        );
    }
}

fn read_paths(dir: &Path, paths: &mut Vec<PathBuf>) -> Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).with_context(|| dir.display().to_string()),
    };
    for entry in entries {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            read_paths(&entry.path(), paths)?;
        } else if entry.path().extension().is_some_and(|ext| ext == "jsonl") {
            paths.push(entry.path());
        }
    }
    Ok(())
}

fn refresh_files(index: &Connection, root: &Path, dirty: &mut HashSet<String>) -> Result<()> {
    let mut paths = Vec::new();
    for name in ["sessions", "archived_sessions"] {
        read_paths(&root.join(name), &mut paths)?;
    }
    let mut keys = HashSet::new();
    for path in paths {
        let key = format!("file:{}", path.display());
        keys.insert(key.clone());
        let file = match fs::File::open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let info = file.metadata()?;
        let mtime = info.modified()?.duration_since(UNIX_EPOCH)?.as_millis() as i64;
        let inode = format!("{}:{}", info.dev(), info.ino());
        let len = info.len();
        let old = index
            .query_row(
                "SELECT stamp, length, position, identity, thread_id FROM sources WHERE key=?",
                [&key],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)? as u64,
                        r.get::<_, i64>(2)? as u64,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()?;
        let mut offset = 0;
        let mut thread = Thread::default();
        if let Some((stamp, length, position, identity, id)) = old {
            if identity == inode && stamp == mtime && len == length {
                continue;
            }
            dirty.insert(id);
            if identity == inode && len > length {
                offset = position;
                thread = load_source(index, &key)?;
            }
        }
        let mut reader = BufReader::with_capacity(128 * 1024, file);
        reader.seek(SeekFrom::Start(offset))?;
        let mut line = Vec::new();
        while offset < len {
            line.clear();
            let bytes = reader.read_until(b'\n', &mut line)? as u64;
            if bytes == 0 || offset + bytes > len || line.last() != Some(&b'\n') {
                break;
            }
            rollout_line(&mut thread, &line);
            offset += bytes;
        }
        thread.updated = mtime;
        save_source(index, &key, &thread, mtime, len, offset, &inode)?;
        dirty.insert(thread.id);
    }
    prune(index, "file:", &keys, dirty)
}

fn load_source(index: &Connection, key: &str) -> Result<Thread> {
    let data: String =
        index.query_row("SELECT data FROM sources WHERE key=?", [key], |r| r.get(0))?;
    Ok(serde_json::from_str(&data)?)
}

fn save_source(
    index: &Connection,
    key: &str,
    thread: &Thread,
    stamp: i64,
    len: u64,
    offset: u64,
    identity: &str,
) -> Result<()> {
    index.execute(
        "INSERT OR REPLACE INTO sources VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            key,
            thread.id,
            stamp,
            i64::try_from(len)?,
            i64::try_from(offset)?,
            identity,
            serde_json::to_string(thread)?
        ],
    )?;
    Ok(())
}

fn prune(
    index: &Connection,
    prefix: &str,
    keys: &HashSet<String>,
    dirty: &mut HashSet<String>,
) -> Result<()> {
    let mut statement = index.prepare("SELECT key,thread_id FROM sources WHERE key GLOB ?")?;
    let old = statement
        .query_map([format!("{prefix}*")], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (key, id) in old {
        if !keys.contains(&key) {
            index.execute("DELETE FROM sources WHERE key=?", [&key])?;
            dirty.insert(id);
        }
    }
    Ok(())
}

fn source_db(path: &Path) -> Result<Option<Connection>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(3))?;
    Ok(Some(db))
}

fn refresh_history(index: &Connection, root: &Path, dirty: &mut HashSet<String>) -> Result<()> {
    let mut keys = HashSet::new();
    if let Some(mut db) = source_db(&root.join("thread_history_1.sqlite"))? {
        let snapshot = db.transaction()?;
        let mut threads = snapshot.prepare(
            "SELECT thread_id,next_rollout_ordinal,next_rollout_byte_offset FROM thread_history_projection_state",
        )?;
        let mut messages = snapshot.prepare(
            "SELECT item_json,created_at_ms FROM thread_items
             WHERE thread_id=? AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal",
        )?;
        let mut rows = threads.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let ordinal: i64 = row.get(1)?;
            let offset: i64 = row.get(2)?;
            let key = format!("sql:{id}");
            keys.insert(key.clone());
            let unchanged = index
                .query_row(
                    "SELECT 1 FROM sources WHERE key=? AND stamp=? AND position=?",
                    params![key, ordinal, offset],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if unchanged {
                continue;
            }
            let mut thread = Thread {
                id: id.clone(),
                ..Thread::default()
            };
            let mut items = messages.query([&id])?;
            while let Some(item) = items.next()? {
                let text = item.get_ref(0)?.as_str()?;
                let data: Value = serde_json::from_str(text)?;
                thread.updated = thread.updated.max(item.get(1)?);
                let user = data["type"] == "userMessage";
                let text = if user {
                    content(&data["content"])
                } else {
                    string(&data["text"]).into()
                };
                add(&mut thread, &data["id"], user, text);
            }
            save_source(index, &key, &thread, ordinal, 0, u64::try_from(offset)?, "")?;
            dirty.insert(id);
        }
    }
    prune(index, "sql:", &keys, dirty)
}

fn refresh_metadata(index: &Connection, root: &Path, dirty: &mut HashSet<String>) -> Result<()> {
    let mut keys = HashSet::new();
    if let Some(db) = source_db(&root.join("state_5.sqlite"))? {
        let mut statement = db.prepare(
            "SELECT id, cwd, coalesce(nullif(name,''),title),
                    max(coalesce(updated_at_ms,updated_at*1000),recency_at_ms),
                    coalesce(thread_source='guardian_review',0)
                        OR source='{\"subagent\":{\"other\":\"guardian\"}}'
             FROM threads",
        )?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let thread = Thread {
                id: row.get(0)?,
                cwd: row.get(1)?,
                title: row.get(2)?,
                updated: row.get(3)?,
                guardian_review: row.get(4)?,
                messages: Vec::new(),
            };
            let key = format!("meta:{}", thread.id);
            keys.insert(key.clone());
            let data = serde_json::to_string(&thread)?;
            let changed = index.execute(
                "INSERT INTO sources VALUES (?1,?2,0,0,0,'',?3)
                 ON CONFLICT(key) DO UPDATE SET data=excluded.data WHERE data<>excluded.data",
                params![key, thread.id, data],
            )?;
            if changed > 0 {
                dirty.insert(thread.id);
            }
        }
    }
    prune(index, "meta:", &keys, dirty)
}

fn merge(base: &mut Vec<Message>, incoming: Vec<Message>) {
    // Consume each existing occurrence once. Repeated messages in a single source
    // stay repeated. Prefer message identity before falling back to role and text.
    let mut used = vec![false; base.len()];
    let mut ids = HashMap::new();
    let mut texts: [HashMap<&str, Vec<usize>>; 2] = Default::default();
    for (i, message) in base.iter().enumerate().rev() {
        if !message.id.is_empty() {
            ids.insert(message.id.as_str(), i);
        }
        texts[usize::from(message.user)]
            .entry(message.text.as_str())
            .or_default()
            .push(i);
    }
    for message in &incoming {
        if let Some(&i) = ids.get(message.id.as_str()) {
            used[i] = true;
        }
    }
    let extra: Vec<_> = incoming
        .into_iter()
        .filter(|message| {
            if ids.contains_key(message.id.as_str()) {
                return false;
            }
            if let Some(matches) = texts[usize::from(message.user)].get_mut(message.text.as_str()) {
                while let Some(i) = matches.pop() {
                    if !used[i] {
                        used[i] = true;
                        return false;
                    }
                }
            }
            true
        })
        .collect();
    base.extend(extra);
}

fn materialize(index: &Connection, id: &str) -> Result<()> {
    if id.is_empty() {
        return Ok(());
    }
    let mut statement = index.prepare_cached(
        "SELECT data FROM sources WHERE thread_id=? ORDER BY key LIKE 'meta:%' DESC, key LIKE 'sql:%' DESC, stamp DESC",
    )?;
    let mut rows = statement.query([id])?;
    let mut thread = Thread::default();
    while let Some(row) = rows.next()? {
        let source: Thread = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        if source.guardian_review {
            thread.guardian_review = true;
            break;
        }
        if thread.title.is_empty() {
            thread.title = source.title;
        }
        if thread.cwd.is_empty() {
            thread.cwd = source.cwd;
        }
        thread.updated = thread.updated.max(source.updated);
        merge(&mut thread.messages, source.messages);
    }
    let old: Option<i64> = index
        .query_row("SELECT rowid FROM threads WHERE id=?", [id], |r| r.get(0))
        .optional()?;
    if let Some(old) = old {
        index.execute("DELETE FROM search WHERE rowid=?", [old])?;
        index.execute("DELETE FROM threads WHERE rowid=?", [old])?;
    }
    if thread.guardian_review || thread.messages.is_empty() {
        return Ok(());
    }
    if thread.title.is_empty() {
        thread.title = thread
            .messages
            .iter()
            .find(|m| m.user)
            .unwrap_or(&thread.messages[0])
            .text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(105)
            .collect();
    }
    let body = thread
        .messages
        .iter()
        .map(|m| m.text.as_str())
        .collect::<Vec<_>>()
        .join("\0");
    let searchable = body.to_lowercase().replace('\0', "\n\n");
    index.execute(
        "INSERT INTO threads(id,cwd,title,updated,body) VALUES (?,?,?,?,?)",
        params![id, thread.cwd, thread.title, thread.updated, body],
    )?;
    index.execute(
        "INSERT INTO search(rowid,body) VALUES (?,?)",
        params![index.last_insert_rowid(), searchable],
    )?;
    Ok(())
}

fn refresh(db: &mut Connection, root: &Path) -> Result<()> {
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS sources(
            key TEXT PRIMARY KEY, thread_id TEXT, stamp INTEGER, length INTEGER,
            position INTEGER, identity TEXT, data TEXT);
         CREATE INDEX IF NOT EXISTS sources_by_thread ON sources(thread_id);
         CREATE TABLE IF NOT EXISTS threads(
            id TEXT UNIQUE, cwd TEXT, title TEXT, updated INTEGER, body TEXT);
         CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body, tokenize='trigram case_sensitive 1', detail=none);",
    )?;
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut dirty = HashSet::new();
    refresh_files(&transaction, root, &mut dirty)?;
    refresh_history(&transaction, root, &mut dirty)?;
    refresh_metadata(&transaction, root, &mut dirty)?;
    for id in dirty.drain() {
        materialize(&transaction, &id)?;
    }
    transaction.commit()?;
    Ok(())
}

#[derive(Serialize)]
struct Hit {
    id: String,
    cwd: String,
    title: String,
    updated: i64,
    count: usize,
    snippet: String,
    root: String,
}

fn search(db: &Connection, query: &str, root: &Path) -> Result<Vec<Hit>> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    // Intersect a few trigrams to shortlist candidates, then count the full
    // literal query within each message.
    let chars: Vec<_> = query.chars().collect();
    let pattern = if chars.len() >= 3 {
        let end = chars.len() - 3;
        let mut starts = vec![0, end / 2, end];
        starts.dedup();
        starts
            .into_iter()
            .map(|start| {
                let trigram: String = chars[start..start + 3].iter().collect();
                format!("\"{}\"", trigram.replace('"', "\"\""))
            })
            .collect::<Vec<_>>()
            .join(" AND ")
    } else {
        String::new()
    };
    let sql = if pattern.is_empty() {
        "SELECT id,cwd,title,updated,body FROM threads WHERE ?1 IS NOT NULL"
    } else {
        "SELECT id,cwd,title,updated,threads.body FROM search JOIN threads ON threads.rowid=search.rowid WHERE search MATCH ?1"
    };
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.query([pattern])?;
    let mut hits = Vec::new();
    while let Some(row) = rows.next()? {
        let body = row.get_ref(4)?.as_str()?;
        let mut count = 0;
        let mut snippet = String::new();
        for message in body.split('\0') {
            let folded = message.to_lowercase();
            let mut matches = folded.match_indices(&query);
            if let Some((start, _)) = matches.next() {
                count += 1 + matches.count();
                if snippet.is_empty() {
                    let preceding = folded[..start].chars().count().saturating_sub(55);
                    snippet = message
                        .chars()
                        .skip(preceding)
                        .take(205)
                        .collect::<String>()
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    if preceding > 0 {
                        snippet.insert_str(0, "…");
                    }
                }
            }
        }
        if count > 0 {
            hits.push(Hit {
                id: row.get(0)?,
                cwd: row.get(1)?,
                title: row.get(2)?,
                updated: row.get(3)?,
                count,
                snippet,
                root: root.to_string_lossy().into_owned(),
            });
        }
    }
    Ok(hits)
}

fn main() -> Result<()> {
    use std::{
        collections::hash_map::DefaultHasher,
        hash::{Hash, Hasher},
    };
    let mut args = env::args().skip(1);
    let command = args.next().context("expected refresh or search")?;
    let query = args.next().unwrap_or_default();
    let home = PathBuf::from(env::var_os("HOME").context("HOME is missing")?);
    let mut roots: Vec<_> = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    roots.push(home.join(".codex"));
    roots.extend(args.map(PathBuf::from));
    let cache = env::var_os("HERDR_CODEX_SEARCH_CACHE")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cache/herdr-codex-search"));
    if !cache.exists() {
        fs::create_dir_all(&cache)?;
        fs::set_permissions(&cache, fs::Permissions::from_mode(0o700))?;
    }
    let mut all = HashMap::<String, Hit>::new();
    let mut seen = HashSet::new();
    for root in roots.into_iter().filter_map(|p| p.canonicalize().ok()) {
        if !seen.insert(root.clone()) {
            continue;
        }
        let mut hasher = DefaultHasher::new();
        root.hash(&mut hasher);
        let path = cache.join(format!("v1-{:016x}.sqlite", hasher.finish()));
        if command == "refresh" {
            let mut db = Connection::open(path)?;
            db.busy_timeout(Duration::from_secs(60))?;
            refresh(&mut db, &root)?;
        } else if command == "search" {
            if let Some(db) = source_db(&path)? {
                for hit in search(&db, &query, &root)? {
                    if all
                        .get(&hit.id)
                        .is_none_or(|old| (hit.count, hit.updated) > (old.count, old.updated))
                    {
                        all.insert(hit.id.clone(), hit);
                    }
                }
            }
        } else {
            anyhow::bail!("unknown command: {command}");
        }
    }
    if command == "search" {
        let mut hits: Vec<_> = all.into_values().collect();
        hits.sort_unstable_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then(b.updated.cmp(&a.updated))
                .then(a.id.cmp(&b.id))
        });
        hits.truncate(80);
        println!("{}", serde_json::to_string(&hits)?);
    }
    Ok(())
}
