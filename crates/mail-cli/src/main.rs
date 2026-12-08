//! `mailsync` — headless driver for the sync engine. Mainly for benchmarking strategies:
//!
//!     MAIL_PASSWORD=app-password cargo run --release -p mail-cli -- bench you@gmail.com

use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use clap::{Parser, Subcommand};
use mail_core::model::{CoreEvent, SyncPhase};
use mail_core::sync::{STRATEGIES, SyncOptions, strategy_by_name};
use mail_core::{Core, NewAccount, Secrets};

mod action_test;
mod probe;

#[derive(Parser)]
#[command(name = "mailsync")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Sync an account from scratch into a fresh directory and report timings.
    Bench {
        email: String,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        port: Option<u16>,
        /// Header strategy to use.
        #[arg(long, default_value = "chunked")]
        strategy: String,
        /// Headers per chunk.
        #[arg(long, default_value_t = 5000)]
        chunk: u32,
        /// Also download message bodies for this many seconds after headers finish.
        #[arg(long, default_value_t = 0)]
        bodies_secs: u64,
        /// Background body connections.
        #[arg(long, default_value_t = 3)]
        body_workers: usize,
        /// Keep the synced data here instead of a temporary directory.
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// List available header strategies.
    Strategies,
    /// A Microsoft account's mail through Microsoft Graph (`on`) instead of IMAP, or back
    /// (`off`), for a mailbox Microsoft won't open over IMAP. The account must already allow
    /// Graph (tags and snooze, on its page in Settings). Quit the app first: each of its
    /// folders syncs again from the start when it next starts.
    GraphMail {
        #[arg(long)]
        data_dir: PathBuf,
        email: String,
        /// on or off
        state: String,
    },
    /// Compare the incremental expunge walk with a full UID comparison for one folder, against
    /// the real server (read-only: EXAMINE). Use a copy of the data directory.
    ReconcileCheck {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        email: String,
        #[arg(long, default_value = "[Gmail]/All Mail")]
        folder: String,
        #[arg(long, default_value_t = 5000)]
        chunk: u32,
    },
    /// Download one omitted attachment straight from the server (read-only: EXAMINE), the way
    /// the app does, and write it to a file.
    FetchPart {
        #[arg(long)]
        email: String,
        #[arg(long, default_value = "imap.gmail.com")]
        host: String,
        #[arg(long, default_value = "[Gmail]/All Mail")]
        folder: String,
        #[arg(long)]
        uid: u32,
        /// Position among the message's omitted attachments.
        #[arg(long, default_value_t = 0)]
        ordinal: usize,
        #[arg(long)]
        out: PathBuf,
    },
    /// Exercise the message-action commands against a real Gmail account on a throwaway test
    /// message it APPENDs to the Inbox (and deletes for good at the end). Nothing else is touched.
    ActionTest {
        #[arg(long)]
        email: String,
        #[arg(long, default_value = "imap.gmail.com")]
        host: String,
    },
    /// Write a stored message's sanitized HTML (what the reader renders) to a file.
    Render {
        /// App data directory (holds mail.db and bodies.db).
        #[arg(long)]
        data_dir: PathBuf,
        /// Internal message id.
        #[arg(long)]
        id: i64,
        #[arg(long)]
        out: PathBuf,
    },
    /// Diagnose one message: raw IMAP responses for its structure and body-only fetch.
    /// Send one test message from `email` to `to` over the account's SMTP server (the same
    /// path the app uses). Uses the password the app stored in the system keychain.
    SendTest {
        email: String,
        #[arg(long)]
        to: String,
        #[arg(long, default_value = "imap.gmail.com")]
        imap_host: String,
    },
    /// Time the address-suggestion index on a data directory; prints counts only (add --show
    /// to see the matches).
    Suggest {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        query: String,
        #[arg(long)]
        show: bool,
    },
    /// Which flags and keywords a server keeps on messages (EXAMINE, or --select). Signs in with
    /// what the app stored in the keychain: the password, or (--microsoft) the refresh token,
    /// which is used for one access token and never saved back.
    Flags {
        email: String,
        #[arg(long)]
        host: String,
        #[arg(long, default_value = "INBOX")]
        folder: String,
        #[arg(long)]
        microsoft: bool,
        /// SELECT instead of EXAMINE: servers only report PERMANENTFLAGS for a writable
        /// selection. Nothing is changed either way.
        #[arg(long)]
        select: bool,
    },
    /// Whether a Microsoft account's sign-in reaches Microsoft Graph, and what it holds there:
    /// the account's categories, and a few messages' categories. Read-only.
    GraphProbe {
        email: String,
    },
    /// Why a Microsoft account's IMAP won't open: signs in in the browser (as the app does, with
    /// Graph too), shows what Microsoft's tokens say the account is, asks Graph who it is, then
    /// tries IMAP on each of Microsoft's servers with each name it might go by. Nothing is
    /// stored or changed.
    MsImapProbe {
        /// The address, to fill in on Microsoft's page.
        email: Option<String>,
    },
    /// A server's folders as it lists them (LIST, with attributes) and which are subscribed
    /// (LSUB). Read-only; signs in as `flags` does.
    Folders {
        email: String,
        #[arg(long)]
        host: String,
        #[arg(long)]
        microsoft: bool,
    },
    /// Uses the password the app stored in the system keychain.
    Probe {
        email: String,
        #[arg(long, default_value = "[Gmail]/All Mail")]
        folder: String,
        #[arg(long)]
        uid: u32,
        #[arg(long, default_value = "imap.gmail.com")]
        host: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()))
        .init();

    match Cli::parse().cmd {
        Cmd::Flags { email, host, folder, microsoft, select } => {
            let secret = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let credentials = if microsoft {
                let tokens = mail_core::oauth::microsoft_refresh(&secret).await?;
                mail_core::imap::Credentials::OAuth2 { access_token: tokens.access_token }
            } else {
                mail_core::imap::Credentials::Password(secret)
            };
            let cfg = mail_core::imap::ServerConfig { host, port: 993, user: email.clone(), credentials };
            let mut conn = mail_core::imap::connect(&cfg).await?;
            let mb = if select { conn.session.select(&folder).await? } else { conn.session.examine(&folder).await? };
            println!("{folder}: {} messages", mb.exists);
            println!("FLAGS: {:?}", mb.flags);
            println!("PERMANENTFLAGS: {:?}", mb.permanent_flags);
            if mb.exists > 0 {
                let fetches = conn.fetch_flags("1:*", None).await?;
                let tagged: Vec<String> = fetches
                    .iter()
                    .filter(|f| !f.keywords.is_empty())
                    .map(|f| format!("{}: {}", f.uid, f.keywords.join(" ")))
                    .collect();
                println!("messages with keywords: {} of {}", tagged.len(), fetches.len());
                for t in tagged.iter().take(20) {
                    println!("  uid {t}");
                }
            }
            let caps = conn.session.capabilities().await?;
            let mut names: Vec<String> = caps.iter().map(|c| format!("{c:?}")).collect();
            names.sort();
            println!("CAPABILITIES: {}", names.join(" "));
            conn.logout().await;
            Ok(())
        }
        Cmd::GraphProbe { email } => {
            let secret = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let tokens = match mail_core::oauth::microsoft_refresh_for(&secret, mail_core::oauth::GRAPH_SCOPES).await {
                Ok(t) => t,
                Err(e) => {
                    println!("Graph token refused: {e:#}");
                    return Ok(());
                }
            };
            println!("Graph token: ok (expires in {} s)", tokens.expires_in);
            // What the app's sync reads (read-only): counts only.
            struct Fixed(String);
            impl mail_core::oauth::TokenStore for Fixed {
                fn refresh_token(&self, _: &str) -> anyhow::Result<String> {
                    Ok(self.0.clone())
                }
                fn save_refresh_token(&self, _: &str, _: &str) -> anyhow::Result<()> {
                    Ok(())
                }
            }
            let session = std::sync::Arc::new(mail_core::oauth::Session::graph(&email, std::sync::Arc::new(Fixed(secret.clone()))));
            match mail_core::graph::Graph::new(session).snapshot().await {
                Ok(snap) => println!(
                    "snapshot: {} categories, {} messages with categories, {} with the app's markers",
                    snap.categories.len(),
                    snap.tagged.len(),
                    snap.markers.len()
                ),
                Err(e) => println!("snapshot failed: {e:#}"),
            }
            let auth = format!("Bearer {}", tokens.access_token);
            for path in [
                "/v1.0/me/outlook/masterCategories",
                "/v1.0/me/mailFolders/inbox/messages?$top=5&$select=subject,categories,internetMessageId",
                "/v1.0/me/messages?$top=5&$select=categories&$filter=categories/any(c:c+ne+'')",
            ] {
                let (status, body) = mail_core::oauth::graph_get(&auth, path).await?;
                println!("GET {path}: HTTP {status}");
                let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                if let Some(items) = v["value"].as_array() {
                    for i in items {
                        // names and categories only; subjects shortened
                        let subject: String = i["subject"].as_str().unwrap_or("").chars().take(30).collect();
                        println!("  {} {} {}", i["displayName"].as_str().unwrap_or(""), subject, i["categories"]);
                    }
                } else {
                    println!("  {}", body.chars().take(300).collect::<String>());
                }
            }
            Ok(())
        }
        Cmd::Folders { email, host, microsoft } => {
            use futures::TryStreamExt;
            let secret = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let credentials = if microsoft {
                let tokens = mail_core::oauth::microsoft_refresh(&secret).await?;
                mail_core::imap::Credentials::OAuth2 { access_token: tokens.access_token }
            } else {
                mail_core::imap::Credentials::Password(secret)
            };
            let cfg = mail_core::imap::ServerConfig { host, port: 993, user: email.clone(), credentials };
            let mut conn = mail_core::imap::connect(&cfg).await?;
            let listed: Vec<_> = conn.session.list(Some(""), Some("*")).await?.try_collect().await?;
            let subscribed: Vec<_> = conn.session.lsub(Some(""), Some("*")).await?.try_collect().await?;
            let subs: std::collections::HashSet<String> = subscribed.iter().map(|n| n.name().to_string()).collect();
            for n in &listed {
                let mark = if subs.contains(n.name()) { "sub" } else { "   " };
                println!("{mark}  {:<40} {:?}", n.name(), n.attributes());
            }
            println!("{} listed, {} subscribed", listed.len(), subscribed.len());
            println!("Exchange: {}", conn.caps.exchange);
            let shown: Vec<String> = conn.list_folders().await?.into_iter().map(|f| f.path.join("/")).collect();
            println!("shown ({}): {}", shown.len(), shown.join(", "));
            conn.logout().await;
            Ok(())
        }
        Cmd::MsImapProbe { email } => ms_imap_probe(email.as_deref()).await,
        Cmd::Probe { email, folder, uid, host } => probe::run(&email, &folder, uid, &host).await,
        Cmd::GraphMail { data_dir, email, state } => {
            let on = match state.as_str() {
                "on" => true,
                "off" => false,
                _ => return Err(anyhow!("say on or off, not {state}")),
            };
            let store = mail_core::store::Store::open(&data_dir)?;
            let account = store
                .accounts()?
                .into_iter()
                .find(|a| a.email.eq_ignore_ascii_case(&email))
                .ok_or_else(|| anyhow!("no account {email} in {}", data_dir.display()))?;
            if on && (account.auth != mail_core::model::AuthKind::Microsoft || account.shared_of.is_some()) {
                return Err(anyhow!("only a Microsoft account of its own (not a shared mailbox) reads its mail through Microsoft Graph"));
            }
            if on && !account.graph {
                return Err(anyhow!("{email} doesn't allow Microsoft Graph yet: turn on tags and snooze through Microsoft on its page in Settings › Accounts first"));
            }
            let changed = store.set_mail_graph(account.id, on)?;
            let via = if on { "Microsoft Graph" } else { "IMAP" };
            if changed {
                println!("{email}: mail through {via}; every folder syncs again when the app next starts");
            } else {
                println!("{email}: mail through {via} already");
            }
            Ok(())
        }
        Cmd::ReconcileCheck { data_dir, email, folder, chunk } => {
            use std::collections::HashSet;
            let store = mail_core::store::Store::open(&data_dir)?;
            let account = store.accounts()?.into_iter().find(|a| a.email == email).ok_or_else(|| anyhow!("no account {email}"))?;
            let f = store.folders(account.id)?.into_iter().find(|f| f.raw_name == folder).ok_or_else(|| anyhow!("no folder {folder}"))?;
            let local = store.local_uids(f.id)?;
            let password = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let cfg = mail_core::imap::ServerConfig {
                host: account.imap_host.clone(),
                port: account.imap_port,
                user: email.clone(),
                credentials: mail_core::imap::Credentials::Password(password),
            };
            let mut conn = mail_core::imap::connect(&cfg).await?;
            let mb = conn.session.examine(&folder).await?;
            println!("{folder}: server {} messages, local {}", mb.exists, local.len());

            let t = Instant::now();
            let walked = mail_core::sync::chunked::reconcile_walk(
                &mut conn,
                &local,
                mb.exists,
                chunk,
                mail_core::sync::chunked::MAX_WALK_STEPS,
            )
            .await?;
            let fell_back = walked.is_none();
            let (mut gone, mut missing) = match walked {
                Some(d) => d,
                None => {
                    let server: HashSet<u32> = conn.uid_search_all().await?.into_iter().collect();
                    let mine: HashSet<u32> = local.iter().copied().collect();
                    (mine.difference(&server).copied().collect(), server.difference(&mine).copied().collect())
                }
            };
            let walk_time = t.elapsed();
            if fell_back {
                println!("walk didn't line up within {} steps; used a full comparison", mail_core::sync::chunked::MAX_WALK_STEPS);
            }
            gone.sort();
            missing.sort();

            let t = Instant::now();
            let server: HashSet<u32> = conn.uid_search_all().await?.into_iter().collect();
            let full_time = t.elapsed();
            let mine: HashSet<u32> = local.iter().copied().collect();
            let mut fgone: Vec<u32> = mine.difference(&server).copied().collect();
            let mut fmissing: Vec<u32> = server.difference(&mine).copied().collect();
            fgone.sort();
            fmissing.sort();
            println!("walk: {} gone, {} missing in {:?}", gone.len(), missing.len(), walk_time);
            println!("full: {} gone, {} missing in {:?}", fgone.len(), fmissing.len(), full_time);
            println!("agree: {}", gone == fgone && missing == fmissing);
            conn.logout().await;
            Ok(())
        }
        Cmd::FetchPart { email, host, folder, uid, ordinal, out } => {
            let password = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let cfg = mail_core::imap::ServerConfig {
                host,
                port: 993,
                user: email,
                credentials: mail_core::imap::Credentials::Password(password),
            };
            let mut conn = mail_core::imap::connect(&cfg).await?;
            conn.session.examine(&folder).await?;
            let t = Instant::now();
            let data = conn.fetch_omitted_part(uid, ordinal, None, None).await?;
            println!("fetched {} bytes in {:?}", data.len(), t.elapsed());
            std::fs::write(&out, &data)?;
            conn.logout().await;
            Ok(())
        }
        Cmd::ActionTest { email, host } => action_test::run(&email, &host).await,
        Cmd::Suggest { data_dir, query, show } => {
            let store = mail_core::store::Store::open(&data_dir)?;
            let t = Instant::now();
            let rows = store.contact_rows()?;
            let read = t.elapsed();
            let me: Vec<String> = store.accounts()?.into_iter().map(|a| a.email.to_ascii_lowercase()).collect();
            let list = mail_core::contacts::build(rows, &me);
            let built = t.elapsed();
            let now = chrono::Utc::now().timestamp();
            let t2 = Instant::now();
            let hits = mail_core::contacts::suggest(&list, &query, 8, now);
            println!("{} contacts: read {read:?}, built {built:?}; '{query}': {} matches in {:?}", list.len(), hits.len(), t2.elapsed());
            if show {
                for h in hits {
                    println!("  {} <{}>", h.name.unwrap_or_default(), h.addr);
                }
            }
            Ok(())
        }
        Cmd::SendTest { email, to, imap_host } => {
            use mail_core::compose;
            use mail_core::model::Addr;
            let (host, port) = mail_core::smtp::default_for(&imap_host).ok_or_else(|| anyhow!("no SMTP server known for {imap_host}"))?;
            let password = keyring::Entry::new("dev.mail-client.imap", &email)?.get_password()?;
            let cfg = mail_core::smtp::SmtpConfig {
                host: host.into(),
                port,
                user: email.clone(),
                credentials: mail_core::imap::Credentials::Password(password),
            };
            let msg = compose::Outgoing {
                from: Some(Addr { name: None, addr: email.clone() }),
                to: vec![Addr { name: None, addr: to.clone() }],
                subject: "mailsync send test".into(),
                html: "<p>This is a <b>test</b> sent by <code>mailsync send-test</code>.</p><ul><li>HTML part</li><li>plain-text part</li></ul>".into(),
                ..Default::default()
            };
            let id = compose::new_message_id(&email);
            let raw = compose::build(&msg, &id, chrono::Utc::now().timestamp())?;
            let t = Instant::now();
            mail_core::smtp::send(&cfg, &email, &msg.recipients(), &raw).await.map_err(|e| anyhow!("{e}"))?;
            println!("sent <{id}> via {host}:{port} in {:?}", t.elapsed());
            Ok(())
        }
        Cmd::Render { data_dir, id, out } => {
            let store = mail_core::store::Store::open(&data_dir)?;
            let raw = store.body(id)?.ok_or_else(|| anyhow!("no body stored for message {id}"))?;
            let detail = mail_core::mime::render(id, &raw, 0).ok_or_else(|| anyhow!("could not parse message"))?;
            std::fs::write(&out, detail.html.unwrap_or_default())?;
            println!("wrote {}", out.display());
            Ok(())
        }
        Cmd::Strategies => {
            for s in STRATEGIES {
                println!("{s}");
            }
            Ok(())
        }
        Cmd::Bench { email, host, port, strategy, chunk, bodies_secs, body_workers, data_dir } => {
            let strat = strategy_by_name(&strategy, chunk).ok_or_else(|| anyhow!("unknown strategy {strategy}"))?;
            let password = match std::env::var("MAIL_PASSWORD") {
                Ok(p) => p,
                Err(_) => rpassword::prompt_password(format!("Password for {email}: "))?,
            };
            let dir = data_dir.unwrap_or_else(|| {
                std::env::temp_dir().join(format!("mailsync-bench-{}", std::process::id()))
            });
            let _ = std::fs::remove_dir_all(&dir);
            let options = SyncOptions { body_workers, download_bodies: bodies_secs > 0, ..Default::default() };
            let core = Core::with_strategy(&dir, Secrets::memory(), strat, options)?;
            let mut events = core.subscribe();

            let t0 = Instant::now();
            let account = core
                .add_account(NewAccount { email, password, display_name: None, imap_host: host, imap_port: port, smtp_host: None, smtp_port: None })
                .await?;
            println!("strategy={strategy} chunk={chunk} provider={:?} data={}", account.provider, dir.display());
            println!("{:>8.2}s  connected + authenticated", t0.elapsed().as_secs_f64());

            let mut saw_folders = false;
            let mut saw_inbox = false;
            let mut last_print = Instant::now();
            let headers_done = loop {
                let ev = tokio::time::timeout(Duration::from_secs(600), events.recv()).await??;
                match ev {
                    CoreEvent::FoldersChanged { .. } if !saw_folders => {
                        saw_folders = true;
                        let n = core.folders(account.id)?.len();
                        println!("{:>8.2}s  folder list ({n} folders)", t0.elapsed().as_secs_f64());
                    }
                    CoreEvent::MessagesChanged { .. } if !saw_inbox => {
                        saw_inbox = true;
                        println!("{:>8.2}s  first headers stored", t0.elapsed().as_secs_f64());
                    }
                    CoreEvent::Sync(s) => match s.phase {
                        SyncPhase::Headers if last_print.elapsed() > Duration::from_millis(500) => {
                            last_print = Instant::now();
                            let name = core
                                .folders(account.id)?
                                .into_iter()
                                .find(|f| Some(f.id) == s.folder_id)
                                .map(|f| f.raw_name)
                                .unwrap_or_default();
                            println!("{:>8.2}s  {name}: {}/{}", t0.elapsed().as_secs_f64(), s.done, s.total);
                        }
                        SyncPhase::Idle => break t0.elapsed(),
                        SyncPhase::Error => println!("error: {}", s.message.unwrap_or_default()),
                        _ => {}
                    },
                    _ => {}
                }
            };
            let total_msgs: u32 = core.folders(account.id)?.iter().map(|f| f.synced_count).sum();
            println!(
                "{:>8.2}s  all headers in sync ({total_msgs} folder entries, {:.0} entries/s)",
                headers_done.as_secs_f64(),
                total_msgs as f64 / headers_done.as_secs_f64()
            );

            if bodies_secs > 0 {
                let start = Instant::now();
                let (_, before) = core.store.count_missing_bodies(account.id)?;
                tokio::time::sleep(Duration::from_secs(bodies_secs)).await;
                let (total, after) = core.store.count_missing_bodies(account.id)?;
                let n = after - before;
                println!(
                    "bodies: {n} downloaded in {:.1}s ({:.1}/s), {after}/{total} local",
                    start.elapsed().as_secs_f64(),
                    n as f64 / start.elapsed().as_secs_f64()
                );
            }
            Ok(())
        }
    }
}

/// A JWT's claims (its payload, unchecked), or None for a token that isn't one (Microsoft
/// accounts' access tokens for Outlook are opaque).
fn jwt_claims(token: &str) -> Option<serde_json::Value> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

async fn ms_imap_probe(hint: Option<&str>) -> Result<()> {
    use mail_core::oauth;
    let redirect = oauth::Redirect::listen().await?;
    let pkce = oauth::Pkce::new();
    let uri = redirect.uri.clone();
    let url = oauth::microsoft_authorize_url(&uri, redirect.state(), &pkce.challenge, hint, true);
    // The link always, in case no browser opens (on Linux, `open` can be another program).
    println!("Signing in in the browser. If it doesn't open, open this:\n{url}");
    let opener = if cfg!(target_os = "macos") { "open" } else if cfg!(windows) { "explorer" } else { "xdg-open" };
    let _ = std::process::Command::new(opener).arg(&url).status();
    let code = redirect.code().await?;
    let tokens = oauth::microsoft_exchange(&code, &pkce.verifier, &uri).await?;
    println!("\ngranted scopes: {}", tokens.scope.as_deref().unwrap_or("?"));

    let mut names: Vec<String> = Vec::new();
    let mut add = |n: Option<&str>| {
        if let Some(n) = n.map(str::trim).filter(|n| n.contains('@')) {
            if !names.iter().any(|x| x.eq_ignore_ascii_case(n)) {
                names.push(n.to_string());
            }
        }
    };
    if let Some(claims) = tokens.id_token.as_deref().and_then(jwt_claims) {
        println!("\nID token:");
        for k in ["email", "preferred_username", "name", "tid", "oid", "sub", "iss", "idp"] {
            if let Some(v) = claims.get(k) {
                println!("  {k}: {v}");
            }
        }
        add(claims["email"].as_str());
        add(claims["preferred_username"].as_str());
    } else {
        println!("\nno ID token");
    }
    match jwt_claims(&tokens.access_token) {
        Some(c) => {
            println!("\nmail access token (a JWT):");
            for k in ["aud", "scp", "upn", "unique_name", "puid", "tid", "idtyp"] {
                if let Some(v) = c.get(k) {
                    println!("  {k}: {v}");
                }
            }
            add(c["upn"].as_str());
            add(c["unique_name"].as_str());
        }
        None => println!("\nmail access token: opaque ({} characters), as for a personal account", tokens.access_token.len()),
    }

    // Graph: who the account is there, and its mailbox's addresses.
    if let Some(refresh) = tokens.refresh_token.as_deref() {
        match oauth::microsoft_refresh_for(refresh, oauth::GRAPH_SCOPES).await {
            Ok(g) => {
                let auth = format!("Bearer {}", g.access_token);
                for path in ["/v1.0/me/mailFolders/inbox?$select=displayName,totalItemCount", "/v1.0/me/messages?$top=1&$select=receivedDateTime,toRecipients"] {
                    match oauth::graph_get(&auth, path).await {
                        Ok((status, body)) => {
                            println!("\nGraph {path}: {status}\n  {}", body.chars().take(800).collect::<String>());
                        }
                        Err(e) => println!("\nGraph {path}: {e:#}"),
                    }
                }
            }
            Err(e) => println!("\nGraph token refused: {e:#}"),
        }
    }
    if let Some(h) = hint {
        add(Some(h));
    }

    println!("\nIMAP, with the mail token:");
    for host in ["outlook.office365.com", "imap-mail.outlook.com", "outlook.office.com"] {
        for user in &names {
            let cfg = mail_core::imap::ServerConfig {
                host: host.into(),
                port: 993,
                user: user.clone(),
                credentials: mail_core::imap::Credentials::OAuth2 { access_token: tokens.access_token.clone() },
            };
            match mail_core::imap::connect(&cfg).await {
                Ok(mut conn) => {
                    let inbox = conn.session.examine("INBOX").await.map(|m| m.exists.to_string()).unwrap_or_else(|e| format!("EXAMINE failed: {e}"));
                    println!("  {host} as {user}: OPENED (INBOX: {inbox} messages)");
                    conn.logout().await;
                }
                Err(e) => println!("  {host} as {user}: {e:#}"),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::jwt_claims;
    use base64::Engine;

    #[test]
    fn a_jwt_s_claims_are_read_and_an_opaque_token_has_none() {
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"email":"john.doe@example.com","tid":"t1"}"#);
        let claims = jwt_claims(&format!("h.{payload}.sig")).expect("claims");
        assert_eq!(claims["email"], "john.doe@example.com");
        assert_eq!(claims["tid"], "t1");
        assert!(jwt_claims("EwBIBMl6BAAUBKgm8k1UswUNwklmy2v7U").is_none(), "an opaque token");
        assert!(jwt_claims("a.not-base64!.c").is_none());
    }
}
