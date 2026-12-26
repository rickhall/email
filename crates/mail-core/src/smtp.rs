//! Sending over SMTP submission: implicit TLS on port 465, STARTTLS on other ports. Each
//! account has its own server (`Account::smtp`); it signs in with the account's credentials.

use std::time::Duration;

use lettre::address::Envelope;
use lettre::transport::smtp::authentication::{Credentials as SmtpCredentials, Mechanism};
use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};

use crate::imap::Credentials;

#[derive(Debug, Clone)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub credentials: Credentials,
}

/// The submission server that goes with a well-known IMAP server, for accounts without an SMTP
/// server of their own.
pub fn default_for(imap_host: &str) -> Option<(&'static str, u16)> {
    Some(match imap_host.trim().to_ascii_lowercase().as_str() {
        "imap.gmail.com" => ("smtp.gmail.com", 465),
        "outlook.office365.com" | "imap-mail.outlook.com" => ("smtp.office365.com", 587),
        "imap.mail.me.com" => ("smtp.mail.me.com", 587),
        "imap.fastmail.com" => ("smtp.fastmail.com", 465),
        "imap.mail.yahoo.com" => ("smtp.mail.yahoo.com", 465),
        _ => return None,
    })
}

#[derive(Debug)]
pub enum SendError {
    /// The server refused it for good (bad address, rejected content, credentials): retrying
    /// the same message won't help.
    Rejected(String),
    /// Couldn't get it through this time (network, server busy): worth retrying.
    Failed(anyhow::Error),
    /// The connection was lost while the server was taking it: it may have gone out, or not. Only
    /// from `send_once`; `send` calls it `Failed`.
    Unsure(anyhow::Error),
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SendError::Rejected(m) => write!(f, "{m}"),
            SendError::Failed(e) | SendError::Unsure(e) => write!(f, "{e:#}"),
        }
    }
}

const TIMEOUT: Duration = Duration::from_secs(60);
/// A server being tried (`check`): one that doesn't answer in this long won't do.
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// Connect, set up TLS and sign in, then leave: whether mail can go out through `cfg` (nothing
/// is sent). The error says what the server answered.
pub async fn check(cfg: &SmtpConfig) -> anyhow::Result<()> {
    crate::imap::ensure_crypto_provider();
    let t = transport_with(cfg, CHECK_TIMEOUT).map_err(|e| anyhow::anyhow!("{e}"))?;
    let run = async {
        match t.test_connection().await {
            Ok(true) => Ok(()),
            Ok(false) => Err(anyhow::anyhow!("The server closed the connection.")),
            Err(e) => Err(anyhow::anyhow!("{}", readable(&e))),
        }
    };
    tokio::time::timeout(CHECK_TIMEOUT + Duration::from_secs(5), run)
        .await
        .unwrap_or_else(|_| Err(anyhow::anyhow!("The server didn't answer.")))
}

/// What an SMTP error says, in words: a turned-down sign-in, else lettre's own.
fn readable(e: &lettre::transport::smtp::Error) -> String {
    let text = e.to_string();
    if e.is_permanent() && (text.contains("535") || text.to_ascii_lowercase().contains("auth")) {
        format!("The server turned down the sign-in ({text}).")
    } else {
        text
    }
}

/// Where a server without a known submission server (`default_for`) probably takes mail, best
/// guesses first: the IMAP server itself (one host for both is common on a server of one's
/// own), then `smtp.` and `mail.` on its domain and on the address's, each on 465 (TLS) then
/// 587 (STARTTLS).
pub fn candidates(imap_host: &str, email: &str) -> Vec<(String, u16)> {
    let imap = imap_host.trim().trim_end_matches('.').to_ascii_lowercase();
    let mut hosts = vec![imap.clone()];
    let mut on = |domain: &str| {
        if domain.contains('.') {
            hosts.push(format!("smtp.{domain}"));
            hosts.push(format!("mail.{domain}"));
        }
    };
    if let Some(rest) = imap.strip_prefix("imap.").or_else(|| imap.strip_prefix("mail.")) {
        on(rest);
    }
    if let Some(domain) = email.trim().rsplit_once('@').map(|(_, d)| d.to_ascii_lowercase()) {
        on(&domain);
    }
    let mut seen = std::collections::HashSet::new();
    hosts.retain(|h| !h.is_empty() && seen.insert(h.clone()));
    hosts.into_iter().flat_map(|h| [(h.clone(), 465), (h, 587)]).collect()
}

/// The first of `candidates` (in their order) that takes a sign-in with `user` and
/// `credentials`; they're all tried at once, so this takes as long as the slowest answer.
pub async fn discover(candidates: &[(String, u16)], user: &str, credentials: &Credentials) -> Option<(String, u16)> {
    let tries = candidates.iter().map(|(host, port)| {
        let cfg = SmtpConfig { host: host.clone(), port: *port, user: user.to_string(), credentials: credentials.clone() };
        async move { check(&cfg).await }
    });
    let results = futures::future::join_all(tries).await;
    for ((host, port), r) in candidates.iter().zip(&results) {
        match r {
            Ok(()) => {
                tracing::info!(port, "outgoing server found");
                return Some((host.clone(), *port));
            }
            Err(e) => tracing::debug!(port, "outgoing server candidate: {e:#}"),
        }
    }
    None
}

/// Send an already-built message to `recipients` (the envelope: To, Cc and Bcc).
pub async fn send(cfg: &SmtpConfig, from: &str, recipients: &[String], raw: &[u8]) -> Result<(), SendError> {
    Mailer::new(cfg)?.send(from, recipients, raw).await
}

/// One account's SMTP sender. Keeps a signed-in connection for a while after use (pooled), and
/// can open one ahead of time (`warm`) so a message leaves the moment its undo window ends.
/// Cheap to clone (the pool is shared).
#[derive(Clone)]
pub struct Mailer {
    transport: AsyncSmtpTransport<Tokio1Executor>,
}

impl Mailer {
    pub fn new(cfg: &SmtpConfig) -> Result<Mailer, SendError> {
        crate::imap::ensure_crypto_provider();
        Ok(Mailer { transport: transport(cfg)? })
    }

    /// Connect and sign in now (the connection waits in the pool); errors show up at `send`.
    pub async fn warm(&self) {
        if let Err(e) = self.transport.test_connection().await {
            tracing::debug!("SMTP warm-up: {e}");
        }
    }

    /// Whether the server answers and takes the sign-in; the connection stays in the pool.
    pub async fn ready(&self) -> Result<(), SendError> {
        match self.transport.test_connection().await {
            Ok(true) => Ok(()),
            Ok(false) => Err(SendError::Failed(anyhow::anyhow!("the outgoing server closed the connection"))),
            Err(e) if e.is_permanent() => Err(SendError::Rejected(e.to_string())),
            Err(e) => Err(SendError::Failed(e.into())),
        }
    }

    /// `send`, telling a message that surely didn't go (`Failed`) from one that may have
    /// (`Unsure`), for one that must never go twice (#26).
    pub async fn send_once(&self, from: &str, recipients: &[String], raw: &[u8]) -> Result<(), SendError> {
        self.ready().await?;
        match self.send(from, recipients, raw).await {
            // (A 4xx answer: not taken. Anything else came after the connection was good.)
            Err(SendError::Failed(e)) => match e.downcast_ref::<lettre::transport::smtp::Error>() {
                Some(s) if s.is_transient() => Err(SendError::Failed(e)),
                // Found before anything was sent (an address the server can't take).
                Some(s) if s.is_client() => Err(SendError::Rejected(s.to_string())),
                _ => Err(SendError::Unsure(e)),
            },
            r => r,
        }
    }

    pub async fn send(&self, from: &str, recipients: &[String], raw: &[u8]) -> Result<(), SendError> {
        let sender = from.trim().parse().map_err(|e| SendError::Rejected(format!("sender address {from}: {e}")))?;
        let mut to = Vec::with_capacity(recipients.len());
        for r in recipients {
            to.push(r.trim().parse().map_err(|e| SendError::Rejected(format!("recipient address {r}: {e}")))?);
        }
        let envelope = Envelope::new(Some(sender), to).map_err(|e| SendError::Rejected(e.to_string()))?;
        match self.transport.send_raw(&envelope, raw).await {
            Ok(_) => Ok(()),
            Err(e) if e.is_permanent() => Err(SendError::Rejected(e.to_string())),
            Err(e) => Err(SendError::Failed(e.into())),
        }
    }
}

fn transport(cfg: &SmtpConfig) -> Result<AsyncSmtpTransport<Tokio1Executor>, SendError> {
    transport_with(cfg, TIMEOUT)
}

fn transport_with(cfg: &SmtpConfig, timeout: Duration) -> Result<AsyncSmtpTransport<Tokio1Executor>, SendError> {
    let builder = if cfg.port == 465 {
        AsyncSmtpTransport::<Tokio1Executor>::relay(&cfg.host)
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&cfg.host)
    }
    .map_err(|e| SendError::Failed(e.into()))?;
    let (credentials, mechanisms) = match &cfg.credentials {
        Credentials::Password(pw) => (SmtpCredentials::new(cfg.user.clone(), pw.clone()), vec![Mechanism::Plain, Mechanism::Login]),
        Credentials::OAuth2 { access_token } => {
            (SmtpCredentials::new(cfg.user.clone(), access_token.clone()), vec![Mechanism::Xoauth2])
        }
    };
    // Greet as [127.0.0.1], not this computer's name: servers write the greeting into the
    // Received header every recipient sees.
    let hello = lettre::transport::smtp::extension::ClientId::Ipv4(std::net::Ipv4Addr::LOCALHOST);
    Ok(builder.port(cfg.port).hello_name(hello).credentials(credentials).authentication(mechanisms).timeout(Some(timeout)).build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_for_a_server_of_ones_own() {
        let c = |imap: &str, email: &str| candidates(imap, email).into_iter().map(|(h, p)| format!("{h}:{p}")).collect::<Vec<_>>();
        assert_eq!(
            c("mail.example.com", "ann@example.com"),
            ["mail.example.com:465", "mail.example.com:587", "smtp.example.com:465", "smtp.example.com:587"]
        );
        assert_eq!(
            c("IMAP.Example.org.", "ann@example.net"),
            [
                "imap.example.org:465",
                "imap.example.org:587",
                "smtp.example.org:465",
                "smtp.example.org:587",
                "mail.example.org:465",
                "mail.example.org:587",
                "smtp.example.net:465",
                "smtp.example.net:587",
                "mail.example.net:465",
                "mail.example.net:587",
            ]
        );
        assert_eq!(c("box.example.com", "ann@example.com")[..2], ["box.example.com:465", "box.example.com:587"]);
    }
}
