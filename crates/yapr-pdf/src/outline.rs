//! Document bookmarks. Keep the original outline dictionaries, including their
//! styling, actions and destinations. Only re-link surviving nodes after deletion.
use std::collections::{HashMap, HashSet};

use lopdf::{dictionary, Dictionary, Object, ObjectId};

use crate::error::{PdfError, Result};
use crate::load::Revision;
use crate::objects::ObjectSource;
use crate::text::text_string;

fn reference(dict: &Dictionary, key: &[u8]) -> Option<ObjectId> {
    dict.get(key).ok()?.as_reference().ok()
}

fn outline_root(rev: &Revision, catalog: ObjectId) -> Option<ObjectId> {
    reference(rev.dict(catalog)?, b"Outlines").filter(|id| rev.dict(*id).is_some())
}

struct Node {
    id: ObjectId,
    children: Vec<Node>,
    closed: bool,
}

type Destinations<'a> = HashMap<&'a [u8], &'a Object>;

/// Both the legacy catalog /Dests dictionary and the /Names /Dests name tree.
fn named_destinations<'a>(rev: &'a Revision, catalog: &'a Dictionary) -> Destinations<'a> {
    let mut entries = HashMap::new();
    if let Some(dict) = rev.get_dict(catalog, b"Dests") {
        for (name, value) in dict.iter() {
            entries.insert(name.as_slice(), value);
        }
    }
    let Some(tree) = rev
        .get_dict(catalog, b"Names")
        .and_then(|d| rev.get_dict(d, b"Dests"))
    else {
        return entries;
    };
    let mut seen = HashSet::new();
    let mut pending = vec![tree];
    while let Some(node) = pending.pop() {
        if let Some(names) = rev.get_array(node, b"Names") {
            for pair in names.chunks_exact(2) {
                if let Ok(name) = rev.resolve(&pair[0]).as_str() {
                    entries.insert(name, &pair[1]);
                }
            }
        }
        for child in rev.get_array(node, b"Kids").unwrap_or_default() {
            if let Ok(id) = child.as_reference() {
                if !seen.insert(id) {
                    continue;
                }
            }
            if let Ok(dict) = rev.resolve(child).as_dict() {
                pending.push(dict);
            }
        }
    }
    entries
}

struct Tree<'a> {
    rev: &'a Revision,
    named: Destinations<'a>,
    original: &'a [ObjectId],
    removed: &'a HashSet<ObjectId>,
    seen: HashSet<ObjectId>,
    changed: bool,
    numeric: Vec<(ObjectId, Vec<Object>)>,
}

impl Tree<'_> {
    fn targets_deleted_page(&mut self, id: ObjectId, item: &Dictionary) -> bool {
        let Some(mut dest) = self.rev.get(item, b"Dest").or_else(|| {
            let action = self.rev.get_dict(item, b"A")?;
            if self.rev.get_name(action, b"S") != Some(b"GoTo") {
                return None;
            }
            self.rev.get(action, b"D")
        }) else {
            return false;
        };
        if let Object::Name(name) | Object::String(name, _) = dest {
            let Some(value) = self.named.get(name.as_slice()) else {
                return false;
            };
            dest = self.rev.resolve(value);
        }
        if let Object::Dictionary(dict) = dest {
            let Some(value) = self.rev.get(dict, b"D") else {
                return false;
            };
            dest = value;
        }
        let Object::Array(array) = dest else {
            return false;
        };
        match array.first() {
            Some(Object::Reference(page)) => self.removed.contains(page),
            // Some producers use a zero-based integer for a local destination.
            // Canonicalise surviving ones so later edits keep targeting that page.
            Some(Object::Integer(index)) => {
                let Some(page) = self.original.get(*index as usize) else {
                    return false;
                };
                if self.removed.contains(page) {
                    return true;
                }
                let mut explicit = array.clone();
                explicit[0] = Object::Reference(*page);
                self.numeric.push((id, explicit));
                false
            }
            _ => false,
        }
    }

    fn children(&mut self, parent: ObjectId, depth: usize) -> Result<Vec<Node>> {
        let mut next = self.rev.dict(parent).and_then(|d| reference(d, b"First"));
        let mut out = Vec::new();
        while let Some(id) = next {
            if depth > 64 || !self.seen.insert(id) {
                return Err(PdfError::Parse(
                    "cyclic or excessively deep bookmark tree".into(),
                ));
            }
            let Some(dict) = self.rev.dict(id) else { break };
            next = reference(dict, b"Next");
            let closed = dict.get(b"Count").and_then(Object::as_i64).unwrap_or(0) < 0;
            let children = self.children(id, depth + 1)?;
            if self.targets_deleted_page(id, dict) {
                self.changed = true;
                // Keep valid children at the removed parent's position.
                out.extend(children);
            } else {
                out.push(Node {
                    id,
                    closed,
                    children,
                });
            }
        }
        Ok(out)
    }
}

/// Return the number of visible descendants, respecting collapsed branches.
fn link(rev: &mut Revision, parent: ObjectId, children: &[Node], closed: bool) -> Result<i64> {
    let mut visible = 0;
    for (i, node) in children.iter().enumerate() {
        let dict = rev.dict_mut(node.id)?;
        dict.set("Parent", parent);
        dict.remove(b"Prev");
        dict.remove(b"Next");
        if i > 0 {
            dict.set("Prev", children[i - 1].id);
        }
        if let Some(next) = children.get(i + 1) {
            dict.set("Next", next.id);
        }
        visible += 1 + link(rev, node.id, &node.children, node.closed)?;
    }
    let dict = rev.dict_mut(parent)?;
    if let (Some(first), Some(last)) = (children.first(), children.last()) {
        dict.set("First", first.id);
        dict.set("Last", last.id);
        dict.set("Count", if closed { -visible } else { visible });
    } else {
        dict.remove(b"First");
        dict.remove(b"Last");
        dict.remove(b"Count");
    }
    Ok(if closed { 0 } else { visible })
}

pub fn prune(
    rev: &mut Revision,
    catalog: ObjectId,
    original: &[ObjectId],
    removed: &HashSet<ObjectId>,
) -> Result<()> {
    let Some(root) = outline_root(rev, catalog) else {
        return Ok(());
    };
    let mut tree = Tree {
        rev,
        named: named_destinations(rev, rev.dict(catalog).unwrap()),
        original,
        removed,
        seen: HashSet::from([root]),
        changed: false,
        numeric: Vec::new(),
    };
    let nodes = tree.children(root, 0)?;
    let Tree {
        changed, numeric, ..
    } = tree;
    for (id, dest) in numeric {
        let dict = rev.dict_mut(id)?;
        dict.remove(b"A");
        dict.set("Dest", dest);
    }
    if changed {
        if nodes.is_empty() {
            rev.dict_mut(catalog)?.remove(b"Outlines");
        } else {
            link(rev, root, &nodes, false)?;
        }
    }
    Ok(())
}

pub fn add(rev: &mut Revision, catalog: ObjectId, page: ObjectId, title: &str) -> Result<()> {
    if title.trim().is_empty() {
        return Err(PdfError::InvalidRequest("empty bookmark title".into()));
    }
    let root = match outline_root(rev, catalog) {
        Some(id) => id,
        None => {
            let id = rev.add(dictionary! { "Type" => "Outlines" });
            rev.dict_mut(catalog)?.set("Outlines", id);
            id
        }
    };
    let id = rev.add(dictionary! {
        "Title" => text_string(title), "Parent" => root,
        "Dest" => vec![Object::Reference(page), "Fit".into()],
    });
    let dict = rev.dict_mut(root)?;
    let last = reference(dict, b"Last");
    let count = dict.get(b"Count").and_then(Object::as_i64).unwrap_or(0);
    dict.set("Count", count.saturating_add(1));
    dict.set("Last", id);
    if let Some(prev) = last {
        rev.dict_mut(prev)?.set("Next", id);
        rev.dict_mut(id)?.set("Prev", prev);
    } else {
        dict.set("First", id);
    }
    Ok(())
}

pub fn rename(rev: &mut Revision, catalog: ObjectId, path: &[u32], title: &str) -> Result<()> {
    let invalid = || PdfError::InvalidRequest("invalid bookmark path or title".into());
    if path.is_empty() || title.trim().is_empty() {
        return Err(invalid());
    }
    let mut id = outline_root(rev, catalog).ok_or_else(invalid)?;
    let mut seen = HashSet::from([id]);
    for &index in path {
        for i in 0..=index {
            let key: &[u8] = if i == 0 { b"First" } else { b"Next" };
            id = rev
                .dict(id)
                .and_then(|d| reference(d, key))
                .ok_or_else(invalid)?;
            if !seen.insert(id) {
                return Err(invalid());
            }
        }
    }
    rev.dict_mut(id)?.set("Title", text_string(title));
    Ok(())
}
