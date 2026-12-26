//! Keep PDF page labels attached to the same pages when the page tree changes.
use std::collections::{BTreeMap, HashMap, HashSet};

use lopdf::{dictionary, Dictionary, Object, ObjectId};

use crate::error::Result;
use crate::load::Revision;
use crate::objects::ObjectSource;
use crate::pages::PageRef;
use crate::text::text_string;

#[derive(PartialEq)]
struct Label {
    prefix: Option<Object>,
    style: Option<Object>,
    number: i64,
}

impl Label {
    fn decimal(index: usize) -> Self {
        Self {
            prefix: None,
            style: Some("D".into()),
            number: index as i64 + 1,
        }
    }

    fn next(mut self) -> Self {
        if self.style.is_some() {
            self.number = self.number.saturating_add(1);
        }
        self
    }

    fn dictionary(&self) -> Dictionary {
        let mut dict = Dictionary::new();
        if let Some(prefix) = &self.prefix {
            dict.set("P", prefix.clone());
        }
        if let Some(style) = &self.style {
            dict.set("S", style.clone());
            if self.number != 1 {
                dict.set("St", self.number);
            }
        }
        dict
    }
}

// Number trees can use multiple levels of indirect /Kids. Never follow a cycle.
fn ranges<'a>(rev: &'a Revision, root: &'a Dictionary) -> BTreeMap<usize, &'a Dictionary> {
    let mut result = BTreeMap::new();
    let mut seen = HashSet::new();
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        if let Some(nums) = rev.get_array(node, b"Nums") {
            for pair in nums.chunks_exact(2) {
                if let (Ok(i), Ok(rule)) = (
                    rev.resolve(&pair[0]).as_i64(),
                    rev.resolve(&pair[1]).as_dict(),
                ) {
                    if let Ok(i) = usize::try_from(i) {
                        result.insert(i, rule);
                    }
                }
            }
        }
        for kid in rev.get_array(node, b"Kids").unwrap_or_default() {
            if let Ok(id) = kid.as_reference() {
                if !seen.insert(id) {
                    continue;
                }
            }
            if let Ok(dict) = rev.resolve(kid).as_dict() {
                pending.push(dict);
            }
        }
    }
    result
}

/// Preserve Roman, alphabetic and prefixed sequences, splitting them only where
/// needed. Plain physical page numbers continue to follow the new positions.
pub fn update(
    rev: &mut Revision,
    catalog: ObjectId,
    original: &[ObjectId],
    pages: &[PageRef],
    edits: &HashMap<ObjectId, String>,
) -> Result<()> {
    let rules = rev
        .dict(catalog)
        .and_then(|d| rev.get_dict(d, b"PageLabels"))
        .map(|root| ranges(rev, root))
        .unwrap_or_default();
    if rules.is_empty() && edits.is_empty() {
        return Ok(());
    }
    let old: HashMap<_, _> = original
        .iter()
        .enumerate()
        .map(|(i, id)| (*id, i))
        .collect();
    let mut nums = Vec::new();
    let mut expected = None;
    for (index, page) in pages.iter().enumerate() {
        let label = if let Some(text) = edits.get(&page.id) {
            if text.is_empty() {
                Label::decimal(index)
            } else {
                Label {
                    prefix: Some(text_string(text)),
                    style: None,
                    number: 1,
                }
            }
        } else {
            old.get(&page.id)
                .and_then(|&i| {
                    let (&start, dict) = rules.range(..=i).next_back()?;
                    let style = rev.get(dict, b"S").cloned();
                    let prefix = rev.get(dict, b"P").cloned();
                    let mut number = 1;
                    if style.is_some() {
                        number = rev
                            .get(dict, b"St")
                            .and_then(|o| o.as_i64().ok())
                            .unwrap_or(1)
                            .max(1)
                            .saturating_add((i - start) as i64);
                    }
                    let label = Label {
                        prefix,
                        style,
                        number,
                    };
                    (label != Label::decimal(i)).then_some(label)
                })
                .unwrap_or_else(|| Label::decimal(index))
        };
        if expected.as_ref() != Some(&label) {
            nums.push(Object::Integer(index as i64));
            nums.push(Object::Dictionary(label.dictionary()));
        }
        expected = Some(label.next());
    }
    if nums.len() == 2 && nums[1] == Object::Dictionary(Label::decimal(0).dictionary()) {
        rev.dict_mut(catalog)?.remove(b"PageLabels");
    } else {
        rev.dict_mut(catalog)?
            .set("PageLabels", dictionary! { "Nums" => nums });
    }
    Ok(())
}
