use lazy_static::lazy_static;
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VkNode {
    pub id: String,
    pub title: String,
    pub url: Option<String>,
    #[serde(rename = "type")]
    pub node_type: String, // category | genre | series | topic | file
    pub children: Option<Vec<VkNode>>,
    pub count: Option<i32>,
    pub extension: Option<String>,
    pub is_loaded: Option<bool>,
    pub structure_only: Option<bool>,
    pub vk_group_id: Option<String>,
    pub vk_topic_id: Option<String>,
    pub vk_owner_id: Option<String>,
    pub vk_doc_id: Option<String>,
    pub vk_access_key: Option<String>,
    pub size_bytes: Option<u64>,
}

lazy_static! {
    static ref RE_HTML_ENTITY: Regex = Regex::new(r"(?i)&(#x[0-9a-f]+|#\d+|[a-z]+);").unwrap();
    static ref RE_BBCODE_TITLE: Regex = Regex::new(r"\[topic-\d+(?:_\d+)?\|([^\]]+)\]").unwrap();
    static ref RE_CLEAN_1: Regex = Regex::new(r"\s*[-–—=]+[>→»]\s*.*$").unwrap();
    static ref RE_CLEAN_2: Regex = Regex::new(r"https?://.*$").unwrap();
    static ref RE_CLEAN_3: Regex = Regex::new(r"[:\-–—]+$").unwrap();
    static ref RE_CLEAN_4: Regex = Regex::new(r"^\s*[-–—'»«•*·]+\s*").unwrap();
    static ref RE_CLEAN_5: Regex = Regex::new(r"\s*[-–—'»«•*·]+\s*$").unwrap();
    // Case-insensitive cleanup for (lien) - mobile compatible
    static ref RE_CLEAN_LIEN: Regex = Regex::new(r"\(lien\)").unwrap();

    static ref RE_BBCODE: Regex = Regex::new(r"\[topic-(\d+)_(\d+)\|([^\]]+)\]").unwrap();
    static ref RE_MENTION: Regex = Regex::new(r"@topic-(\d+)_(\d+)(?:\?post=(\d+))?(?:\s*\(([^)]+)\))?").unwrap();
    // Support VK's .com and .ru domains plus mobile subdomains. VK now exposes
    // the default Vkomic board through vk.ru, while older indexes use vk.com.
    static ref RE_URL: Regex = Regex::new(r"https?://(?:[a-z0-9]+\.)?vk\.(?:com|ru)/topic-(\d+)_(\d+)(?:\?post=(\d+))?").unwrap();
    // Newer VK board links can point to topics through /boardGROUP?...topic...
    static ref RE_BOARD_URL: Regex = Regex::new(r"https?://(?:[a-z0-9]+\.)?vk\.(?:com|ru)/board(\d+)\?[^\s\]]*(?:topic-|topic_id=|tid=)(?:-?\d+_)?(\d+)").unwrap();
    // Inverted format: https://vk.ru/topic-XXX|Titre] - BBCode malformed
    static ref RE_URL_INVERTED: Regex = Regex::new(r"https?://(?:[a-z0-9]+\.)?vk\.(?:com|ru)/topic-(\d+)_(\d+)\|([^\]]+)\]").unwrap();
    // Support documents in text: https://vk.ru/doc-123_456 (optionally with ?hash=...&dl=...)
    static ref RE_DOC_URL: Regex = Regex::new(r#"https?://(?:[a-z0-9]+\.)?vk\.(?:com|ru)/doc(-?\d+)_(\d+)(?:\?([^\s\]\)"'<>]+))?"#).unwrap();
}

/// VK API text fields are HTML-escaped: "Alys &amp; Vicky".
pub fn decode_html_entities(text: &str) -> String {
    RE_HTML_ENTITY
        .replace_all(text, |caps: &regex::Captures| {
            let entity = &caps[1];
            let code_point = if let Some(hex) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
                u32::from_str_radix(hex, 16).ok()
            } else if let Some(decimal) = entity.strip_prefix('#') {
                decimal.parse::<u32>().ok()
            } else {
                None
            };
            let decoded = match code_point {
                Some(code) => char::from_u32(code).filter(|c| *c != '\0').map(String::from),
                None => match entity.to_ascii_lowercase().as_str() {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" => Some("'".to_string()),
                    "nbsp" => Some(" ".to_string()),
                    _ => None,
                },
            };
            decoded.unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned()
}

pub fn clean_title(text: &str) -> String {
    let decoded = decode_html_entities(text);
    let mut cleaned = decoded.clone();

    // BBCode [topic-xxx|Titre]
    if let Some(caps) = RE_BBCODE_TITLE.captures(&decoded) {
        cleaned = caps[1].to_string();
    }

    cleaned = RE_CLEAN_1.replace_all(&cleaned, "").to_string();
    cleaned = RE_CLEAN_2.replace_all(&cleaned, "").to_string();
    cleaned = RE_CLEAN_3.replace_all(&cleaned, "").to_string();
    cleaned = RE_CLEAN_4.replace_all(&cleaned, "").to_string();
    cleaned = RE_CLEAN_5.replace_all(&cleaned, "").to_string();
    // Mobile-compatible: case-insensitive (lien) removal
    cleaned = RE_CLEAN_LIEN.replace_all(&cleaned, "").to_string();

    cleaned.trim().to_string()
}

pub fn parse_topic_body(text: &str, exclude_topic_id: Option<&str>) -> Vec<VkNode> {
    let mut nodes: Vec<VkNode> = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();

    // 1. BBCode
    for caps in RE_BBCODE.captures_iter(text) {
        let group_id = &caps[1];
        let topic_id = &caps[2];
        let link_text = &caps[3];

        if let Some(ex) = exclude_topic_id {
            if topic_id == ex {
                continue;
            }
        }

        let unique_id = format!("topic_{}", topic_id);

        let mut title = clean_title(link_text);
        if title.len() < 2 {
            title = format!("Topic {}", topic_id);
        }

        if title.len() < 200 {
            if let Some(existing) = nodes.iter_mut().find(|n| n.id == unique_id) {
                if !title.starts_with("Topic ")
                    && !existing.title.contains(&title)
                    && existing.title.len() + title.len() + 3 < 200
                {
                    existing.title = format!("{} - {}", existing.title, title);
                }
            } else {
                seen_ids.insert(unique_id.clone());
                nodes.push(VkNode {
                    id: unique_id,
                    title,
                    node_type: "genre".to_string(),
                    url: Some(format!("https://vk.ru/topic-{}_{}", group_id, topic_id)),
                    vk_group_id: Some(group_id.to_string()),
                    vk_topic_id: Some(topic_id.to_string()),
                    children: Some(Vec::new()),
                    is_loaded: Some(false),
                    count: None,
                    extension: None,
                    structure_only: None,
                    vk_owner_id: None,
                    vk_doc_id: None,
                    vk_access_key: None,
                    size_bytes: None,
                });
            }
        }
    }

    // 2. Mentions @topic-XXX_YYY
    for caps in RE_MENTION.captures_iter(text) {
        let group_id = &caps[1];
        let topic_id = &caps[2];
        let _post_id = caps.get(3).map(|m| m.as_str());
        let link_text = caps.get(4).map(|m| m.as_str());

        if let Some(ex) = exclude_topic_id {
            if topic_id == ex {
                continue;
            }
        }

        let unique_id = format!("topic_{}", topic_id);

        let mut title = match link_text {
            Some(t) => clean_title(t),
            None => format!("Topic {}", topic_id),
        };
        if title.len() < 2 {
            title = format!("Topic {}", topic_id);
        }

        if title.len() < 200 {
            if let Some(existing) = nodes.iter_mut().find(|n| n.id == unique_id) {
                if !title.starts_with("Topic ")
                    && !existing.title.contains(&title)
                    && existing.title.len() + title.len() + 3 < 200
                {
                    existing.title = format!("{} - {}", existing.title, title);
                }
            } else {
                seen_ids.insert(unique_id.clone());
                nodes.push(VkNode {
                    id: unique_id,
                    title,
                    node_type: "genre".to_string(),
                    url: Some(format!("https://vk.ru/topic-{}_{}", group_id, topic_id)),
                    vk_group_id: Some(group_id.to_string()),
                    vk_topic_id: Some(topic_id.to_string()),
                    children: Some(Vec::new()),
                    is_loaded: Some(false),
                    count: None,
                    extension: None,
                    structure_only: None,
                    vk_owner_id: None,
                    vk_doc_id: None,
                    vk_access_key: None,
                    size_bytes: None,
                });
            }
        }
    }

    // 3. Plain URLs (Topics & Docs) - Mobile-compatible parsing
    let lines: Vec<&str> = text.lines().collect();

    for (i, line) in lines.iter().enumerate() {
        // 3a. Inverted format: https://vk.com/topic-XXX|Titre] (malformed BBCode)
        // Mobile finds ~150 extra BD with this format
        for caps in RE_URL_INVERTED.captures_iter(line) {
            let group_id = &caps[1];
            let topic_id = &caps[2];
            let link_text = &caps[3];

            if let Some(ex) = exclude_topic_id {
                if topic_id == ex {
                    continue;
                }
            }

            let unique_id = format!("topic_{}", topic_id);

            let mut title = clean_title(link_text);
            if title.len() < 2 {
                title = format!("Topic {}", topic_id);
            }

            if title.len() < 200 {
                if let Some(existing) = nodes.iter_mut().find(|n| n.id == unique_id) {
                    if !existing.title.contains(&title) {
                        existing.title = format!("{} - {}", existing.title, title);
                    }
                } else {
                    seen_ids.insert(unique_id.clone());
                    nodes.push(VkNode {
                        id: unique_id,
                        title,
                        node_type: "genre".to_string(),
                        url: Some(format!("https://vk.ru/topic-{}_{}", group_id, topic_id)),
                        vk_group_id: Some(group_id.to_string()),
                        vk_topic_id: Some(topic_id.to_string()),
                        children: Some(Vec::new()),
                        is_loaded: Some(false),
                        count: None,
                        extension: None,
                        structure_only: None,
                        vk_owner_id: None,
                        vk_doc_id: None,
                        vk_access_key: None,
                        size_bytes: None,
                    });
                }
            }
        }

        // 3b. Standard topic URLs with improved title detection (mobile logic)
        let mut topic_links: Vec<(String, String, usize, usize, Option<String>)> = Vec::new();

        for caps in RE_URL.captures_iter(line) {
            let url_match = caps.get(0).unwrap();
            topic_links.push((
                caps[1].to_string(),
                caps[2].to_string(),
                url_match.start(),
                url_match.end(),
                caps.get(3).map(|m| m.as_str().to_string()),
            ));
        }

        for caps in RE_BOARD_URL.captures_iter(line) {
            let url_match = caps.get(0).unwrap();
            topic_links.push((
                caps[1].to_string(),
                caps[2].to_string(),
                url_match.start(),
                url_match.end(),
                None,
            ));
        }

        for (group_id, topic_id, url_start, url_end, _post_id) in topic_links {
            // Skip if already processed via inverted format
            if let Some(ex) = exclude_topic_id {
                if topic_id == ex {
                    continue;
                }
            }

            // Ignore post_id to merge all links pointing to the same topic
            let unique_id = format!("topic_{}", topic_id);

            /*if seen_ids.contains(&unique_id) {
                continue;
            }*/

            // Mobile title extraction priority:
            // 1. Text before URL on same line
            // 2. Previous line (if not a URL)
            // 3. Text after URL on same line (fallback)
            let mut title = String::new();

            // Try text before URL
            let before_text = &line[..url_start].trim();
            if !before_text.is_empty() && before_text.len() > 1 {
                title = clean_title(before_text);
            }

            // Try previous line if no title found
            if (title.is_empty() || title.len() < 2) && i > 0 {
                let prev_line = lines[i - 1].trim();
                if !prev_line.contains("vk.com")
                    && !prev_line.contains("vk.ru")
                    && prev_line.len() > 2
                {
                    title = clean_title(prev_line);
                }
            }

            // Try text after URL as fallback (mobile behavior)
            if (title.is_empty() || title.len() < 2) && url_end < line.len() {
                let after_text = &line[url_end..].trim();
                if !after_text.is_empty()
                    && after_text.len() > 2
                    && !after_text.contains("vk.com")
                    && !after_text.contains("vk.ru")
                {
                    title = clean_title(after_text);
                }
            }

            if title.is_empty() || title.len() < 2 {
                title = format!("Topic {}", topic_id);
            }

            if title.len() < 200 {
                if let Some(existing) = nodes.iter_mut().find(|n| n.id == unique_id) {
                    if !existing.title.contains(&title) {
                        existing.title = format!("{} - {}", existing.title, title);
                    }
                } else {
                    seen_ids.insert(unique_id.clone());
                    nodes.push(VkNode {
                        id: unique_id,
                        title,
                        node_type: "genre".to_string(),
                        url: Some(format!("https://vk.ru/topic-{}_{}", group_id, topic_id)),
                        vk_group_id: Some(group_id.to_string()),
                        vk_topic_id: Some(topic_id.to_string()),
                        children: Some(Vec::new()),
                        is_loaded: Some(false),
                        count: None,
                        extension: None,
                        structure_only: None,
                        vk_owner_id: None,
                        vk_doc_id: None,
                        vk_access_key: None,
                        size_bytes: None,
                    });
                }
            }
        }

        // 3c. Documents in text (deduplicated against attachment docs in merge_topic_children)
        for caps in RE_DOC_URL.captures_iter(line) {
            let owner_id = &caps[1];
            let doc_id = &caps[2];
            let raw_query = caps.get(3).map(|m| decode_html_entities(m.as_str()));

            let unique_id = format!("doc_{}_{}", owner_id, doc_id);
            if seen_ids.contains(&unique_id) {
                continue;
            }

            // Preserve signed query parameters (?hash=...&dl=...) when present in the post text.
            let doc_url = match raw_query {
                Some(ref q)
                    if !q.is_empty()
                        && (q.contains("hash=") || q.contains("dl=")) =>
                {
                    format!("https://vk.ru/doc{}_{}?{}", owner_id, doc_id, q)
                }
                _ => format!("https://vk.ru/doc{}_{}", owner_id, doc_id),
            };

            // Find URL position for title extraction
            let url_match = caps.get(0).unwrap();
            let url_start = url_match.start();

            // Title detection (mobile logic)
            let mut title = String::new();

            // Text before document URL
            let before_text = &line[..url_start].trim();
            if !before_text.is_empty() && before_text.len() > 1 {
                title = clean_title(before_text);
            }

            // Previous line if needed
            if (title.is_empty() || title.len() < 2) && i > 0 {
                let prev_line = lines[i - 1].trim();
                if !prev_line.contains("vk.com")
                    && !prev_line.contains("vk.ru")
                    && prev_line.len() > 2
                {
                    title = clean_title(prev_line);
                }
            }

            // Heuristic: if title contains "telecharger" or "download", use previous line
            if (title.to_lowercase().contains("telecharger")
                || title.to_lowercase().contains("download"))
                && i > 0
            {
                let prev_line = lines[i - 1].trim();
                if !prev_line.contains("vk.com")
                    && !prev_line.contains("vk.ru")
                    && prev_line.len() > 2
                {
                    title = clean_title(prev_line);
                }
            }

            if title.is_empty() || title.len() < 2 {
                title = format!("Document {}", doc_id);
            }

            seen_ids.insert(unique_id.clone());
            nodes.push(VkNode {
                id: unique_id,
                title,
                node_type: "file".to_string(),
                url: Some(doc_url),
                extension: Some("FILE".to_string()),
                vk_owner_id: Some(owner_id.to_string()),
                vk_doc_id: Some(doc_id.to_string()),
                vk_group_id: None,
                vk_topic_id: None,
                children: None,
                is_loaded: Some(true),
                count: None,
                structure_only: None,
                vk_access_key: None,
                size_bytes: None,
            });
        }
    }

    nodes
}

fn normalize_vk_doc_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let host = rest.split('/').next().unwrap_or("").to_ascii_lowercase();
        if host == "vk.com"
            || host == "vk.ru"
            || host.ends_with(".vk.com")
            || host.ends_with(".vk.ru")
            || host.ends_with(".userapi.com")
        {
            return format!("https://{rest}");
        }
    }
    trimmed.to_string()
}

fn collect_documents_from_attachments(
    attachments: &[serde_json::Value],
    nodes: &mut Vec<VkNode>,
    seen_keys: &mut std::collections::HashSet<String>,
) {
    for att in attachments {
        match att.get("type").and_then(|t| t.as_str()) {
            Some("doc") => {
                if let Some(doc) = att.get("doc") {
                    let raw_url = doc.get("url").and_then(|u| u.as_str()).unwrap_or("");
                    if raw_url.is_empty() {
                        continue;
                    }
                    let url = normalize_vk_doc_url(raw_url);
                    let doc_id = doc.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
                    let owner_id = doc.get("owner_id").and_then(|o| o.as_i64());

                    let dedup_key = match (owner_id, doc_id) {
                        (Some(owner), id) if id > 0 => format!("{owner}_{id}"),
                        _ => url.clone(),
                    };
                    if !seen_keys.insert(dedup_key) {
                        continue;
                    }

                    let title = doc
                        .get("title")
                        .and_then(|t| t.as_str())
                        .unwrap_or("Document");
                    let ext = doc
                        .get("ext")
                        .and_then(|e| e.as_str())
                        .map(|e| e.to_uppercase());
                    let size = doc.get("size").and_then(|s| s.as_u64());
                    let access_key = doc.get("access_key").and_then(|a| a.as_str());

                    nodes.push(VkNode {
                        id: format!("doc_{}", doc_id),
                        title: decode_html_entities(title),
                        node_type: "file".to_string(),
                        url: Some(url),
                        extension: ext,
                        size_bytes: size,
                        vk_owner_id: owner_id.map(|o| o.to_string()),
                        vk_doc_id: Some(doc_id.to_string()),
                        vk_access_key: access_key.map(|a| a.to_string()),
                        is_loaded: Some(true),
                        children: None,
                        count: None,
                        structure_only: None,
                        vk_group_id: None,
                        vk_topic_id: None,
                    });
                }
            }
            Some("wall") => {
                if let Some(wall) = att.get("wall") {
                    if let Some(wall_atts) = wall.get("attachments").and_then(|a| a.as_array()) {
                        collect_documents_from_attachments(wall_atts, nodes, seen_keys);
                    }
                    if let Some(history) = wall.get("copy_history").and_then(|h| h.as_array()) {
                        for repost in history {
                            if let Some(repost_atts) =
                                repost.get("attachments").and_then(|a| a.as_array())
                            {
                                collect_documents_from_attachments(repost_atts, nodes, seen_keys);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

/// Extract documents (PDF, CBZ, CBR, ZIP...) from VK comment attachments,
/// including documents inside reposted wall attachments.
pub fn extract_documents(items: &[serde_json::Value]) -> Vec<VkNode> {
    let mut nodes = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();

    for item in items {
        if let Some(attachments) = item.get("attachments").and_then(|a| a.as_array()) {
            collect_documents_from_attachments(attachments, &mut nodes, &mut seen_keys);
        }
    }

    nodes
}

/// Combine sub-topics/text links with attachment documents, dropping bare
/// text `vk.ru/doc…` links whenever the same document exists as a signed
/// attachment (bare links return an HTML page instead of the file).
pub fn merge_topic_children(parsed: Vec<VkNode>, documents: Vec<VkNode>) -> Vec<VkNode> {
    let attachment_keys: std::collections::HashSet<(String, String)> = documents
        .iter()
        .filter_map(|doc| Some((doc.vk_owner_id.clone()?, doc.vk_doc_id.clone()?)))
        .collect();

    let mut children: Vec<VkNode> = parsed
        .into_iter()
        .filter(|node| {
            if node.node_type != "file" {
                return true;
            }
            match (&node.vk_owner_id, &node.vk_doc_id) {
                (Some(owner), Some(doc_id)) => {
                    !attachment_keys.contains(&(owner.clone(), doc_id.clone()))
                }
                _ => true,
            }
        })
        .collect();
    children.extend(documents);
    children
}

#[cfg(test)]
mod tests {
    use super::{
        decode_html_entities, extract_documents, merge_topic_children, parse_topic_body,
    };

    #[test]
    fn decodes_html_entities_in_vk_text() {
        assert_eq!(decode_html_entities("Alys &amp; Vicky"), "Alys & Vicky");
        assert_eq!(decode_html_entities("&quot;Tintin&quot; T01"), "\"Tintin\" T01");
        assert_eq!(decode_html_entities("L&#39;Arabe du futur"), "L'Arabe du futur");
        assert_eq!(decode_html_entities("&#x41;&#X1F600;"), "A😀");
        // One pass only, and unknown or invalid entities are left alone.
        assert_eq!(decode_html_entities("a &amp;amp; b"), "a &amp; b");
        assert_eq!(decode_html_entities("Tom & Jerry &unknown; &#0;"), "Tom & Jerry &unknown; &#0;");
    }

    #[test]
    fn decodes_document_and_topic_titles() {
        let items = vec![serde_json::json!({
            "attachments": [{ "type": "doc", "doc": {
                "id": 1, "owner_id": 2, "title": "Alys &amp; Vicky - T01.pdf", "url": "https://vk.com/doc2_1?hash=x"
            }}]
        })];
        assert_eq!(extract_documents(&items)[0].title, "Alys & Vicky - T01.pdf");

        let nodes = parse_topic_body("Tom &amp; Jerry\nhttps://vk.ru/topic-203785966_1", None);
        assert_eq!(nodes[0].title, "Tom & Jerry");
    }

    #[test]
    fn parses_vk_ru_topic_links_from_the_default_index() {
        let text = "BDs en français / French comics books\nhttps://vk.ru/topic-203785966_47386771\n\nMangas en français / Mangas in french\nhttps://vk.ru/topic-203785966_47423270\n\nComics en français / Comics in french\nhttps://vk.ru/topic-203785966_47543940";

        let nodes = parse_topic_body(text, None);

        assert_eq!(nodes.len(), 3);
        assert_eq!(nodes[0].title, "BDs en français / French comics books");
        assert_eq!(nodes[0].vk_topic_id.as_deref(), Some("47386771"));
        assert_eq!(
            nodes[0].url.as_deref(),
            Some("https://vk.ru/topic-203785966_47386771")
        );
    }

    #[test]
    fn deduplicates_bare_doc_text_links_against_attachments_and_extracts_wall_docs() {
        let items = vec![
            serde_json::json!({
                "text": "Tome 1 https://vk.com/doc-203785966_42\nTome 2 https://vk.ru/doc-203785966_99?hash=abc&amp;dl=xyz",
                "attachments": [
                    {
                        "type": "doc",
                        "doc": {
                            "id": 42,
                            "owner_id": -203785966,
                            "title": "Tome 1.cbz",
                            "ext": "cbz",
                            "url": "http://vk.ru/doc-203785966_42?hash=real&dl=sig"
                        }
                    },
                    {
                        "type": "wall",
                        "wall": {
                            "attachments": [{
                                "type": "doc",
                                "doc": {
                                    "id": 77,
                                    "owner_id": -203785966,
                                    "title": "Tome 3.pdf",
                                    "ext": "pdf",
                                    "url": "https://vk.ru/doc-203785966_77?hash=w&dl=s"
                                }
                            }]
                        }
                    }
                ]
            }),
        ];

        let parsed = parse_topic_body(items[0]["text"].as_str().unwrap(), None);
        let docs = extract_documents(&items);
        let merged = merge_topic_children(parsed, docs);

        assert_eq!(merged.len(), 3);
        // Bare doc 42 from text was replaced by the signed attachment (upgraded to https).
        let doc42 = merged.iter().find(|n| n.vk_doc_id.as_deref() == Some("42")).unwrap();
        assert_eq!(doc42.id, "doc_42");
        assert_eq!(
            doc42.url.as_deref(),
            Some("https://vk.ru/doc-203785966_42?hash=real&dl=sig")
        );
        // Signed query string on text-only doc 99 was preserved and HTML-decoded.
        let doc99 = merged.iter().find(|n| n.vk_doc_id.as_deref() == Some("99")).unwrap();
        assert_eq!(
            doc99.url.as_deref(),
            Some("https://vk.ru/doc-203785966_99?hash=abc&dl=xyz")
        );
        // Wall-nested attachment doc 77 was extracted.
        assert!(merged.iter().any(|n| n.vk_doc_id.as_deref() == Some("77")));
    }
}
