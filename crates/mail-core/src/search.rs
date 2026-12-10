//! Quick-search query parsing: user syntax -> a tree of conditions (`Node`) whose text terms are
//! SQLite FTS5 MATCH expressions, per term, for the header index (msg_fts), the text of the
//! messages (body_fts), the text in attachments (file_fts) and the whole header block (head_fts).
//!
//! Syntax: words are ANDed and prefix-matched across sender, recipients, subject and the
//! message's text; `"quoted phrases"`; `from:`, `to:`, `subject:`, `body:`, `attachment:`,
//! `header:` restrict a term to one field; `-term`, `!term` or `NOT term` excludes; `a OR b`
//! either; `( … )` groups; `AND` may be written out. AND binds tighter than OR (`a b OR c` is
//! `(a b) OR c`). The operators count only in capitals and unquoted: `or` and `"OR"` are words.
//! Typing never makes an error: a missing `)` closes at the end, a stray one or a dangling
//! operator is left out. Anything FTS5 would treat as an operator is quoted, so arbitrary input
//! is safe. `tag:` and the states (`is:starred`, `is:unread`, `is:read`, `has:attachment`)
//! aren't text: they're leaves of their own, the store's conditions on the message.

#[derive(Debug, PartialEq)]
struct Term {
    field: Option<&'static str>,
    text: String,
}

fn field_column(name: &str) -> Option<&'static str> {
    Some(match name.to_ascii_lowercase().as_str() {
        "from" => "sender",
        "to" | "cc" => "recipients",
        "subject" | "subj" => "subject",
        "body" | "text" => "body",
        "attachment" | "attachments" | "file" | "files" => "attachments",
        "header" | "headers" => "headers",
        _ => return None,
    })
}

/// A query's pieces: words (quotes kept, so `from:"Ada L"` is one), the operators, the brackets.
#[derive(Debug, PartialEq)]
enum Token {
    Word(String),
    Or,
    And,
    Not,
    Open,
    Close,
}

fn tokens(input: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut chars = input.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let Some(&c) = chars.peek() else { break };
        match c {
            '(' => {
                chars.next();
                out.push(Token::Open);
                continue;
            }
            ')' => {
                chars.next();
                out.push(Token::Close);
                continue;
            }
            // `-term`, `!term`, `-(…)`: a lone `-` or `!` is nothing.
            '-' | '!' => {
                chars.next();
                if chars.peek().is_some_and(|c| !c.is_whitespace()) {
                    out.push(Token::Not);
                }
                continue;
            }
            _ => {}
        }
        // A raw word up to whitespace or a closing bracket, honoring quotes anywhere in it.
        let mut raw = String::new();
        let mut quoted = false;
        while let Some(&c) = chars.peek() {
            if c == '"' {
                quoted = !quoted;
            } else if !quoted && (c.is_whitespace() || c == ')') {
                break;
            }
            raw.push(c);
            chars.next();
        }
        out.push(match raw.as_str() {
            "OR" => Token::Or,
            "AND" => Token::And,
            "NOT" => Token::Not,
            _ => Token::Word(raw),
        });
    }
    out
}

/// One condition a query is made of.
#[derive(Debug, PartialEq)]
pub enum Leaf {
    /// Words looked for in the indexes.
    Text(TermMatch),
    /// `tag:work`, `tag:"to do"`: the tag's name, as typed.
    Tag(String),
    /// `is:starred`, `has:attachment`…
    State(State),
}

/// A query as a tree of conditions on a message.
#[derive(Debug, PartialEq)]
pub enum Node {
    Leaf(Leaf),
    And(Vec<Node>),
    Or(Vec<Node>),
    Not(Box<Node>),
}

impl Node {
    /// Does it name something a message has, so the search needn't look at every message? A
    /// NOT doesn't (but a state's does: `-is:read` is a state too, as View options › Show has);
    /// an AND does if any part does; an OR only if each branch does.
    fn positive(&self) -> bool {
        match self {
            Node::Leaf(_) => true,
            Node::Not(n) => matches!(n.as_ref(), Node::Leaf(Leaf::State(_))),
            Node::And(v) => v.iter().any(Node::positive),
            Node::Or(v) => v.iter().all(Node::positive),
        }
    }
}

/// A word as a leaf: a tag, a state or text (None when it has nothing to search for).
fn leaf(raw: &str, plain: &[&str]) -> Option<Leaf> {
    if let Some((prefix, value)) = raw.split_once(':') {
        if prefix.eq_ignore_ascii_case("tag") {
            let name = value.replace('"', " ");
            let name = name.trim();
            return (!name.is_empty()).then(|| Leaf::Tag(name.to_string()));
        }
        if let Some(state) = State::parse(prefix, value) {
            return Some(Leaf::State(state));
        }
    }
    let (field, body) = match raw.split_once(':') {
        Some((f, rest)) => match field_column(f) {
            Some(col) => (Some(col), rest),
            None => (None, raw),
        },
        None => (None, raw),
    };
    let text = body.replace('"', " ").split_whitespace().collect::<Vec<_>>().join(" ");
    text.chars().any(|c| c.is_alphanumeric()).then(|| Leaf::Text(term_match(&Term { field, text }, plain)))
}

/// How deep brackets and NOTs may nest. Each level is a recursion here, in the SQL and in
/// dropping the tree, and a query can come from an AI app reading a stranger's mail: tens of
/// thousands of `(` would overflow the stack and abort the app. Deeper ones are left out, as a
/// stray `)` is.
const MAX_DEPTH: usize = 32;

/// The grammar's parser, over the tokens: or = and ("OR" and)*; and = unary (["AND"] unary)*;
/// unary = "NOT" unary | "(" or ")" | word.
struct Parser<'a> {
    tokens: Vec<Token>,
    at: usize,
    plain: &'a [&'a str],
    /// The brackets and NOTs open around this point (at most `MAX_DEPTH`).
    depth: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.at)
    }

    fn or(&mut self) -> Option<Node> {
        let mut branches = Vec::new();
        loop {
            branches.extend(self.and());
            match self.peek() {
                Some(Token::Or) => self.at += 1,
                _ => break,
            }
        }
        match branches.len() {
            0 => None,
            1 => branches.pop(),
            _ => Some(Node::Or(branches)),
        }
    }

    fn and(&mut self) -> Option<Node> {
        let mut parts = Vec::new();
        loop {
            match self.peek() {
                None | Some(Token::Or) | Some(Token::Close) => break,
                Some(Token::And) => self.at += 1,
                _ => parts.extend(self.unary()),
            }
        }
        match parts.len() {
            0 => None,
            1 => parts.pop(),
            _ => Some(Node::And(parts)),
        }
    }

    fn unary(&mut self) -> Option<Node> {
        let token = self.tokens.get(self.at)?;
        self.at += 1;
        match token {
            // Nested too deep: left out (what follows is read as if it weren't there).
            Token::Not | Token::Open if self.depth >= MAX_DEPTH => None,
            Token::Not => {
                // (A NOT before an operator or the end is nothing.)
                match self.peek() {
                    None | Some(Token::Or) | Some(Token::And) | Some(Token::Close) => None,
                    _ => {
                        self.depth += 1;
                        let inner = self.unary();
                        self.depth -= 1;
                        inner.map(|n| Node::Not(Box::new(n)))
                    }
                }
            }
            Token::Open => {
                self.depth += 1;
                let inner = self.or();
                self.depth -= 1;
                if self.peek() == Some(&Token::Close) {
                    self.at += 1;
                }
                inner
            }
            Token::Word(raw) => leaf(raw, self.plain).map(Node::Leaf),
            Token::Or | Token::And | Token::Close => None,
        }
    }
}

/// A message's state a search can ask for, as View options › Show can.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Starred,
    Unread,
    Read,
    Attachment,
}

impl State {
    fn parse(prefix: &str, value: &str) -> Option<State> {
        Some(match (prefix.to_ascii_lowercase().as_str(), value.to_ascii_lowercase().as_str()) {
            ("is", "starred" | "flagged") => State::Starred,
            ("is", "unread") => State::Unread,
            ("is", "read") => State::Read,
            ("has", "attachment" | "attachments") => State::Attachment,
            _ => return None,
        })
    }

    /// The condition on `messages m`, as `ListFilter`'s.
    pub fn sql(self) -> &'static str {
        match self {
            State::Starred => "(m.flags & 2) != 0",
            State::Unread => "(m.flags & 1) = 0",
            State::Read => "(m.flags & 1) != 0",
            State::Attachment => "m.has_attachments != 0",
        }
    }
}

/// Fields a plain (unprefixed) term may match.
pub const ALL_FIELDS: &[&str] = &["sender", "recipients", "subject", "body", "attachments", "headers"];
/// Those it matches when no fields are given: not the headers, where most words are
/// (servers' names, addresses), unless asked for.
const DEFAULT_FIELDS: &[&str] = &["sender", "recipients", "subject", "body", "attachments"];
/// The ones in the header index (msg_fts); `body` is body_fts and `attachments` file_fts,
/// tables of their own.
const HEAD_FIELDS: &[&str] = &["sender", "recipients", "subject"];

/// One term of a query as FTS5 expressions, one per index: `head` for msg_fts (sender,
/// recipients, subject), `body` for body_fts and `files` for file_fts (the text in
/// attachments), `headers` for head_fts (every header); None where it isn't looked for. A
/// message matches a term when any matches.
#[derive(Debug, PartialEq)]
pub struct TermMatch {
    pub head: Option<String>,
    pub body: Option<String>,
    pub files: Option<String>,
    pub headers: Option<String>,
}

fn term_match(t: &Term, plain: &[&str]) -> TermMatch {
    let p = format!("\"{}\"*", t.text.replace('"', "\"\""));
    let (head, body, files, headers) = match t.field {
        Some("body") => (None, Some(p), None, None),
        Some("attachments") => (None, None, Some(p), None),
        Some("headers") => (None, None, None, Some(p)),
        Some(col) => (Some(format!("{col} : {p}")), None, None, None),
        None => {
            let cols: Vec<&str> = HEAD_FIELDS.iter().copied().filter(|f| plain.contains(f)).collect();
            let head = match cols.len() {
                0 => None,
                n if n < HEAD_FIELDS.len() => Some(format!("{{{}}} : {p}", cols.join(" "))),
                _ => Some(p.clone()),
            };
            let body = plain.contains(&"body").then(|| p.clone());
            let files = plain.contains(&"attachments").then(|| p.clone());
            (head, body, files, plain.contains(&"headers").then_some(p))
        }
    };
    TermMatch { head, body, files, headers }
}

/// A query as a tree, or None if it finds nothing: nothing to search for, or a branch that
/// names nothing a message has (`-draft` alone, `invoice OR -draft`), which would mean looking
/// at every message. `fields` limits plain terms to those fields (unknown names ignored; empty =
/// all but the headers).
pub fn parse_query(query: &str, fields: &[&str]) -> Option<Node> {
    let mut plain: Vec<&str> = ALL_FIELDS.iter().copied().filter(|f| fields.contains(f)).collect();
    if plain.is_empty() {
        plain = DEFAULT_FIELDS.to_vec();
    }
    let mut p = Parser { tokens: tokens(query), at: 0, plain: &plain, depth: 0 };
    let mut parts = Vec::new();
    // A stray `)` ends `or` early: what follows it is still the query.
    while p.at < p.tokens.len() {
        parts.extend(p.or());
        p.at += 1;
    }
    let node = match parts.len() {
        0 => return None,
        1 => parts.pop()?,
        _ => Node::And(parts),
    };
    node.positive().then_some(node)
}

#[cfg(test)]
mod tests {
    use super::{Leaf, Node, State, TermMatch};

    /// A query of words ANDed (some negated): each as (head expression, body expression,
    /// negated); None if it finds nothing.
    fn terms_in(q: &str, fields: &[&str]) -> Option<Vec<(Option<String>, Option<String>, bool)>> {
        let one = |n: &Node| {
            let (negated, n) = match n {
                Node::Not(inner) => (true, inner.as_ref()),
                n => (false, n),
            };
            let Node::Leaf(Leaf::Text(TermMatch { head, body, files, .. })) = n else { panic!("not a text term: {n:?}") };
            // The text in attachments is looked through wherever the message's text is,
            // unless only one of the two was asked for.
            let only_files = files.is_some() && body.is_none();
            (head.clone(), if only_files { files.clone().map(|f| format!("files:{f}")) } else { body.clone() }, negated)
        };
        super::parse_query(q, fields).map(|n| match &n {
            Node::And(v) => v.iter().map(one).collect(),
            n => vec![one(n)],
        })
    }
    fn terms(q: &str) -> Option<Vec<(Option<String>, Option<String>, bool)>> {
        terms_in(q, &[])
    }
    /// A plain term: everywhere.
    fn both(p: &str) -> (Option<String>, Option<String>, bool) {
        (Some(p.to_string()), Some(p.to_string()), false)
    }
    fn head(e: &str) -> (Option<String>, Option<String>, bool) {
        (Some(e.to_string()), None, false)
    }
    /// The first text term's FTS expressions.
    fn text(q: &str, fields: &[&str]) -> TermMatch {
        fn first(n: Node) -> Option<TermMatch> {
            match n {
                Node::Leaf(Leaf::Text(t)) => Some(t),
                Node::Leaf(_) => None,
                Node::Not(n) => first(*n),
                Node::And(v) | Node::Or(v) => v.into_iter().find_map(first),
            }
        }
        first(super::parse_query(q, fields).unwrap()).unwrap()
    }
    /// The tree in short: words as themselves, tags as `#name`, states as `is:…`, `-` for NOT,
    /// `( … )` for AND and `[ … | … ]` for OR.
    fn tree(q: &str) -> Option<String> {
        fn show(n: &Node) -> String {
            match n {
                Node::Leaf(Leaf::Text(t)) => {
                    let e = t.head.clone().or(t.body.clone()).or(t.files.clone()).or(t.headers.clone()).unwrap();
                    e.rsplit(" : ").next().unwrap().trim_end_matches('*').trim_matches('"').to_string()
                }
                Node::Leaf(Leaf::Tag(name)) => format!("#{name}"),
                Node::Leaf(Leaf::State(s)) => format!("is:{s:?}").to_lowercase(),
                Node::Not(n) => format!("-{}", show(n)),
                Node::And(v) => format!("({})", v.iter().map(show).collect::<Vec<_>>().join(" ")),
                Node::Or(v) => format!("[{}]", v.iter().map(show).collect::<Vec<_>>().join(" | ")),
            }
        }
        super::parse_query(q, &[]).map(|n| show(&n))
    }

    #[test]
    fn builds_expressions() {
        assert_eq!(terms("invoice").unwrap(), [both(r#""invoice"*"#)]);
        assert_eq!(terms("  ada  bob ").unwrap(), [both(r#""ada"*"#), both(r#""bob"*"#)]);
        assert_eq!(terms(r#""weekly report""#).unwrap(), [both(r#""weekly report"*"#)]);
        assert_eq!(terms(r#"from:"Ada L" subject:q3"#).unwrap(), [head(r#"sender : "Ada L"*"#), head(r#"subject : "q3"*"#)]);
        assert_eq!(terms("to:ada@example.com").unwrap(), [head(r#"recipients : "ada@example.com"*"#)]);
        assert_eq!(terms("body:refund").unwrap(), [(None, Some(r#""refund"*"#.to_string()), false)]);
        let mut not_draft = both(r#""draft"*"#);
        not_draft.2 = true;
        assert_eq!(terms("report -draft").unwrap(), [both(r#""report"*"#), not_draft.clone()]);
        assert_eq!(terms("report !draft").unwrap(), [both(r#""report"*"#), not_draft.clone()]);
        assert_eq!(terms("report NOT draft").unwrap(), [both(r#""report"*"#), not_draft]);
        // Unknown "field" is just text; operators in lowercase or quoted, and stray punctuation, are words.
        assert_eq!(terms("re:meeting").unwrap(), [both(r#""re:meeting"*"#)]);
        assert_eq!(terms(r#"and or not "OR""#).unwrap(), [both(r#""and"*"#), both(r#""or"*"#), both(r#""not"*"#), both(r#""OR"*"#)]);
        assert_eq!(terms("-draft"), None);
        assert_eq!(terms(" @ \" "), None);
        assert_eq!(terms("AND OR NOT"), None);
    }

    /// How deep a tree goes.
    fn depth(n: &Node) -> usize {
        match n {
            Node::Leaf(_) => 1,
            Node::Not(inner) => 1 + depth(inner),
            Node::And(v) | Node::Or(v) => 1 + v.iter().map(depth).max().unwrap_or(0),
        }
    }

    /// Brackets and NOTs nest at most `MAX_DEPTH` deep: thousands of them (from a stranger's
    /// mail, through an AI app) don't overflow the stack; what's deeper is left out.
    #[test]
    fn nesting_is_capped() {
        let word = |n: &Node| matches!(n, Node::Leaf(Leaf::Text(_)));
        let n = 5000;
        let deep = format!("{}invoice{}", "(".repeat(n), ")".repeat(n));
        let tree = super::parse_query(&deep, &[]).expect("still a search");
        assert!(word(&tree), "{tree:?}");
        // Unclosed, and with words at each level: still capped.
        let tree = super::parse_query(&format!("{}invoice", "(a OR ".repeat(n)), &[]).unwrap();
        assert!(depth(&tree) <= 2 * super::MAX_DEPTH + 2, "{}", depth(&tree));
        // NOTs: an even count is the word; the ones too deep are left out.
        let tree = super::parse_query(&format!("invoice {}draft", "-".repeat(n)), &[]).unwrap();
        assert!(depth(&tree) <= super::MAX_DEPTH + 2, "{}", depth(&tree));
        let tree = super::parse_query(&format!("invoice {}draft", "NOT ".repeat(n)), &[]).unwrap();
        assert!(depth(&tree) <= super::MAX_DEPTH + 2, "{}", depth(&tree));
        // Within the cap, nothing changes.
        assert_eq!(super::parse_query("((invoice))", &[]), super::parse_query("invoice", &[]));
        assert!(matches!(super::parse_query("invoice NOT NOT draft", &[]), Some(Node::And(_))));
    }

    #[test]
    fn or_and_brackets() {
        let t = |q| tree(q).unwrap();
        assert_eq!(t("invoice OR receipt"), "[invoice | receipt]");
        // AND binds tighter, written out or not.
        assert_eq!(t("a b OR c"), "[(a b) | c]");
        assert_eq!(t("a AND b OR c AND d"), "[(a b) | (c d)]");
        assert_eq!(t("a (b OR c)"), "(a [b | c])");
        assert_eq!(t("(a OR b) -(c OR d)"), "([a | b] -[c | d])");
        assert_eq!(t("from:jane OR from:john"), "[jane | john]");
        assert_eq!(t("tag:work OR is:starred"), "[#work | is:starred]");
        assert_eq!(t(r#"tag:"to do" OR has:attachments"#), "[#to do | is:attachment]");
        assert_eq!(t("NOT (a OR b) c"), "(-[a | b] c)");
        // Each branch needs something a message has: an exclusion alone would read every message.
        assert_eq!(tree("invoice OR -newsletter"), None);
        assert_eq!(tree("-(a OR b)"), None);
        assert_eq!(tree("a OR (-b -c)"), None);
        assert_eq!(t("a OR (b -c)"), "[a | (b -c)]");
    }

    #[test]
    fn typing_never_errs() {
        let t = |q| tree(q).unwrap();
        // A missing `)` closes at the end; a stray one is left out.
        assert_eq!(t("(a OR b"), "[a | b]");
        assert_eq!(t("a (b OR (c"), "(a [b | c])");
        assert_eq!(t("a) OR b"), "(a b)");
        assert_eq!(t("a ) b"), "(a b)");
        // A dangling operator, or one with nothing on a side, is ignored.
        assert_eq!(t("a OR"), "a");
        assert_eq!(t("OR a"), "a");
        assert_eq!(t("a OR OR b"), "[a | b]");
        assert_eq!(t("a AND"), "a");
        assert_eq!(t("a NOT"), "a");
        assert_eq!(t("a - b"), "(a b)");
        assert_eq!(t("a ()"), "a");
        assert_eq!(t("(((a)))"), "a");
        // Brackets end a word only outside quotes.
        assert_eq!(t(r#"(subject:"q3 (draft)" OR b)"#), "[q3 (draft) | b]");
        assert_eq!(tree("()"), None);
        assert_eq!(tree(")("), None);
    }

    #[test]
    fn tags_and_states() {
        let t = |q| tree(q).unwrap();
        assert_eq!(t("invoice tag:work"), "(invoice #work)");
        assert_eq!(t(r#"tag:"to do" from:bob"#), "(#to do bob)");
        assert_eq!(t("hashtag:x"), "hashtag:x");
        assert_eq!(t("is:starred invoice"), "(is:starred invoice)");
        assert_eq!(t("from:bob -is:read HAS:Attachments"), "(bob -is:read is:attachment)");
        assert_eq!(t("is:flagged"), "is:starred");
        // Unknown states are text, as any word with a colon is.
        assert_eq!(t("is:important this:that"), "(is:important this:that)");
        assert_eq!(super::parse_query("tag:work", &[]), Some(Node::Leaf(Leaf::Tag("work".into()))));
        assert_eq!(super::parse_query("-is:read", &[]), Some(Node::Not(Box::new(Node::Leaf(Leaf::State(State::Read))))));
        assert_eq!(t("invoice OR -is:read"), "[invoice | -is:read]");
        assert_eq!(super::parse_query("is:unread", &[]), Some(Node::Leaf(Leaf::State(State::Unread))));
    }

    #[test]
    fn limits_plain_terms_to_fields() {
        let f = |q, fields: &[&str]| terms_in(q, fields).unwrap();
        assert_eq!(f("ada", &["sender"]), [head(r#"{sender} : "ada"*"#)]);
        assert_eq!(f("ada", &["subject", "sender"]), [head(r#"{sender subject} : "ada"*"#)]);
        assert_eq!(f("ada", &["sender", "recipients", "subject"]), [head(r#""ada"*"#)]);
        assert_eq!(f("ada", &["sender", "body"]), [(Some(r#"{sender} : "ada"*"#.into()), Some(r#""ada"*"#.into()), false)]);
        assert_eq!(f("ada", &["body"]), [(None, Some(r#""ada"*"#.into()), false)]);
        assert_eq!(f("ada", &["bogus"]), [both(r#""ada"*"#)]);
        assert_eq!(f("ada", &["attachments"]), [(None, Some(r#"files:"ada"*"#.into()), false)]);
        let t = [text("ada", &["body"])];
        assert_eq!((t[0].body.is_some(), t[0].files.is_some()), (true, false), "Text alone isn't the attachments");
        let t = [text("attachment:wombat", &[])];
        assert_eq!((t[0].head.is_none(), t[0].body.is_none(), t[0].files.as_deref()), (true, true, Some(r#""wombat"*"#)));
        // Explicit prefixes win over the field limit.
        assert_eq!(f("to:bob ada", &["subject"]), [head(r#"recipients : "bob"*"#), head(r#"{subject} : "ada"*"#)]);
    }

    #[test]
    fn headers_only_when_asked() {
        // Not by default (every message's headers name servers and addresses)...
        let t = [text("eventCreated", &[])];
        assert_eq!(t[0].headers, None);
        // ...but ticked, alone or with others, or with `header:`.
        let t = [text("eventCreated", &["headers"])];
        assert_eq!((t[0].head.is_none(), t[0].body.is_none(), t[0].files.is_none(), t[0].headers.as_deref()), (true, true, true, Some(r#""eventCreated"*"#)));
        let t = [text("ada", &["sender", "headers"])];
        assert_eq!((t[0].head.as_deref(), t[0].headers.is_some()), (Some(r#"{sender} : "ada"*"#), true));
        let t = [text("header:eventCreated", &["subject"])];
        assert_eq!((t[0].head.is_none(), t[0].headers.as_deref()), (true, Some(r#""eventCreated"*"#)));
        // A header's name and value together: a phrase.
        let t = [text("headers:X-Mailer:Acme", &[])];
        assert_eq!(t[0].headers.as_deref(), Some(r#""X-Mailer:Acme"*"#));
    }
}
