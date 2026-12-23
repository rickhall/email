//! A work or school account's company directory (Microsoft Graph's `/users`): coworkers found by
//! name or address while they're looked for. Searched there, never copied here. Its sign-in is
//! one of its own (`oauth::MICROSOFT_DIRECTORY_SCOPES`), so an organization that refuses it takes
//! nothing from the mail or the contacts.

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

/// What's asked about someone: all that the permission (User.ReadBasic.All) has.
const FIELDS: &str = "id,displayName,givenName,surname,mail";

/// Someone in the directory, with an address to write to.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub id: String,
    pub name: String,
    pub first: String,
    pub last: String,
    pub email: String,
}

/// An account that has a directory to search, and whether that's turned on.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    pub account_id: i64,
    pub on: bool,
}

/// The request for the people whose name has words starting with `query`'s, or whose address
/// starts with it. (Graph's search takes quotes and backslashes as its own: left out.)
fn search_path(query: &str, limit: usize) -> Option<String> {
    let q = query.chars().map(|c| if c == '"' || c == '\\' || c.is_control() { ' ' } else { c }).collect::<String>();
    let q = q.split_whitespace().collect::<Vec<_>>().join(" ");
    if q.is_empty() {
        return None;
    }
    let search = crate::graph::encode(&format!("\"displayName:{q}\" OR \"mail:{q}\""));
    Some(format!("/v1.0/users?$search={search}&$count=true&$orderby=displayName&$top={limit}&$select={FIELDS}"))
}

/// The people in an answer who have an address (rooms and accounts without one are left out).
fn people(v: &Value) -> Vec<Person> {
    let text = |u: &Value, key: &str| u[key].as_str().unwrap_or("").trim().to_string();
    v["value"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|u| Person { id: text(u, "id"), name: text(u, "displayName"), first: text(u, "givenName"), last: text(u, "surname"), email: text(u, "mail") })
        .filter(|p| p.email.contains('@'))
        .collect()
}

pub(crate) async fn search(graph: &crate::graph::Graph, query: &str, limit: usize) -> Result<Vec<Person>> {
    let Some(path) = search_path(query, limit) else { return Ok(Vec::new()) };
    Ok(people(&graph.call("GET", &path, None).await?))
}

/// Whether the directory can be read at all (a guest, or an organization that keeps it closed, can't).
pub(crate) async fn check(graph: &crate::graph::Graph) -> Result<()> {
    graph.call("GET", "/v1.0/users?$top=1&$select=id", None).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_is_asked() {
        let path = search_path("  jane  d\"o\\e&x ", 20).unwrap();
        assert!(path.starts_with("/v1.0/users?$search=%22displayName%3Ajane+d+o+e%26x%22".replace('+', "%20").as_str()), "{path}");
        assert!(path.contains("%20OR%20%22mail%3Ajane%20d%20o%20e%26x%22&$count=true"), "{path}");
        assert!(path.contains("&$top=20&"));
        assert_eq!(search_path(" \"\" ", 20), None);
    }

    #[test]
    fn who_is_found() {
        let v = json!({ "@odata.count": 2, "value": [
            { "id": "1", "displayName": "Jane Doe", "givenName": "Jane", "surname": "Doe", "mail": "jane.doe@example.com" },
            { "id": "2", "displayName": "Service", "givenName": null, "surname": null, "mail": null },
        ] });
        let jane = Person { id: "1".into(), name: "Jane Doe".into(), first: "Jane".into(), last: "Doe".into(), email: "jane.doe@example.com".into() };
        assert_eq!(people(&v), [jane]);
        assert!(people(&json!({})).is_empty());
    }
}
