mod common;

use common::*;
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use yapr_pdf::{apply_document_changes, apply_page_ops, DocumentChanges, PageOp};

fn bytes(mut doc: Document) -> Vec<u8> {
    let mut data = Vec::new();
    doc.save_to(&mut data).unwrap();
    data
}

fn reference(d: &Dictionary, key: &[u8]) -> ObjectId {
    d.get(key).unwrap().as_reference().unwrap()
}

fn delete(input: &[u8], pages: &[u32]) -> Vec<u8> {
    apply_document_changes(
        input,
        None,
        &DocumentChanges {
            deleted_pages: pages.to_vec(),
            ..Default::default()
        },
        &[],
    )
    .unwrap()
}

#[test]
fn reclaim_orphans_despite_links_keep_shared_resources_and_metadata() {
    let mut doc = load(&simple_pdf(3, "P"), None);
    let ids = page_ids(&doc);
    let dead = doc.add_object(Stream::new(dictionary! {}, vec![b'X'; 500_000]));
    doc.get_dictionary_mut(ids[1])
        .unwrap()
        .set("Contents", dead);
    // These references would otherwise keep the deleted page and its content alive.
    let dest = doc.add_object(vec![Object::Reference(ids[1]), "Fit".into()]);
    doc.catalog_mut().unwrap().set("OpenAction", dest);
    let link = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Link", "Dest" => dest, "Rect" => rect([0, 0, 5, 5])
    });
    doc.get_dictionary_mut(ids[0])
        .unwrap()
        .set("Annots", vec![link.into()]);
    let info = doc.add_object(dictionary! { "Title" => Object::string_literal("Keep me") });
    doc.trailer.set("Info", info);

    let out = delete(&bytes(doc), &[1, 1]);
    let doc = load(&out, None);
    assert!(out.len() < 10_000);
    assert!(!doc.objects.contains_key(&dead));
    assert!(!doc.trailer.has(b"Prev"));
    assert_eq!(
        doc.get_dictionary(info)
            .unwrap()
            .get(b"Title")
            .unwrap()
            .as_str()
            .unwrap(),
        b"Keep me"
    );
    assert_eq!(markers(&out, None), ["P1", "P3"]);
    assert!(!yapr_pdf::list_fonts(&out, None).unwrap().is_empty());
}

#[test]
fn preserve_signed_bytes_and_filter_the_outline() {
    let mut doc = load(&simple_pdf(3, "P"), None);
    let sig = doc.add_object(dictionary! {
        "Type" => "Sig", "ByteRange" => vec![0.into(), 9.into(), 13.into(), 50.into()],
        "Contents" => Object::string_literal("signature placeholder")
    });
    doc.catalog_mut()
        .unwrap()
        .set("Perms", dictionary! { "DocMDP" => sig });
    let input = apply_page_ops(
        &bytes(doc),
        None,
        &[PageOp::AddBookmark {
            page: 1,
            title: "removed".into(),
        }],
        &[],
    )
    .unwrap();
    let out = delete(&input, &[1]);
    assert!(out.starts_with(&input));
    let doc = load(&out, None);
    assert!(!doc.catalog().unwrap().has(b"Outlines"));
    assert_eq!(markers(&out, None), ["P1", "P3"]);
}

#[test]
fn named_and_direct_destinations_promote_children_and_repair_siblings() {
    let mut doc = load(&simple_pdf(4, "P"), None);
    let pages = page_ids(&doc);
    let root = doc.new_object_id();
    let first = doc.new_object_id();
    let parent = doc.new_object_id();
    let child = doc.new_object_id();
    let last = doc.new_object_id();
    let removed = doc.add_object(vec![Object::Reference(pages[1]), "Fit".into()]);
    let leaf = doc.add_object(dictionary! {
        "Names" => vec![Object::string_literal("named"), dictionary! { "D" => removed }.into()],
    });
    let names =
        doc.add_object(dictionary! { "Dests" => dictionary! { "Kids" => vec![leaf.into()] } });
    let goto =
        doc.add_object(dictionary! { "S" => "GoTo", "D" => Object::string_literal("named") });
    doc.catalog_mut().unwrap().set("Names", names);
    doc.catalog_mut()
        .unwrap()
        .set("Dests", dictionary! { "legacy" => removed });
    doc.catalog_mut().unwrap().set("Outlines", root);
    doc.set_object(
        root,
        dictionary! {"Type" => "Outlines", "First" => first, "Last" => last, "Count" => 4 },
    );
    doc.set_object(first, dictionary! {
        "Title" => Object::string_literal("legacy"), "Parent" => root, "Next" => parent, "Dest" => "legacy"
    });
    doc.set_object(
        parent,
        dictionary! {
            "Title" => Object::string_literal("named"), "A" => goto, "Parent" => root,
            "Prev" => first, "Next" => last, "First" => child, "Last" => child, "Count" => -1
        },
    );
    doc.set_object(
        child,
        dictionary! {
            "Title" => Object::string_literal("keep"), "Parent" => parent,
            "Dest" => vec![Object::Reference(pages[2]), "Fit".into()]
        },
    );
    doc.set_object(last, dictionary! {
        "Title" => Object::string_literal("remote"), "Parent" => root, "Prev" => parent,
        "A" => dictionary! { "S" => "GoToR", "D" => vec![1.into(), "Fit".into()], "F" => Object::string_literal("other.pdf") }
    });
    let out = delete(&bytes(doc), &[1]);
    let doc = load(&out, None);
    let tree = doc.get_dictionary(root).unwrap();
    assert_eq!(reference(tree, b"First"), child);
    assert_eq!(reference(tree, b"Last"), last);
    assert_eq!(tree.get(b"Count").unwrap().as_i64().unwrap(), 2);
    let kids = doc.get_dictionary(child).unwrap();
    assert_eq!(reference(kids, b"Parent"), root);
    assert_eq!(reference(kids, b"Next"), last);
    assert!(!kids.has(b"Prev"));
    assert_eq!(reference(doc.get_dictionary(last).unwrap(), b"Prev"), child);
    assert!(!doc.objects.contains_key(&parent));
    assert!(!doc.objects.contains_key(&first));
}

#[test]
fn edit_one_label_in_a_number_tree_and_preserve_its_neighbours() {
    let mut doc = load(&simple_pdf(6, "P"), None);
    let rule = doc.add_object(dictionary! { "S" => "r", "St" => 3 });
    let leaf = doc.add_object(dictionary! { "Nums" => vec![0.into(), rule.into()] });
    doc.catalog_mut()
        .unwrap()
        .set("PageLabels", dictionary! { "Kids" => vec![leaf.into()] });
    let out = apply_page_ops(
        &bytes(doc),
        None,
        &[PageOp::SetPageLabel {
            page: 3,
            label: "附录".into(),
        }],
        &[],
    )
    .unwrap();
    let out = delete(&out, &[0, 2]);
    let doc = load(&out, None);
    let nums = doc
        .catalog()
        .unwrap()
        .get(b"PageLabels")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"Nums")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(nums.len(), 6);
    assert_eq!(
        nums[1]
            .as_dict()
            .unwrap()
            .get(b"St")
            .unwrap()
            .as_i64()
            .unwrap(),
        4
    );
    assert_eq!(
        nums[3].as_dict().unwrap().get(b"P").unwrap(),
        &yapr_pdf::text::text_string("附录")
    );
    assert_eq!(
        nums[5]
            .as_dict()
            .unwrap()
            .get(b"St")
            .unwrap()
            .as_i64()
            .unwrap(),
        7
    );
    let out = apply_page_ops(
        &out,
        None,
        &[PageOp::SetPageLabel {
            page: 1,
            label: String::new(),
        }],
        &[],
    )
    .unwrap();
    let doc = load(&out, None);
    let nums = doc
        .catalog()
        .unwrap()
        .get(b"PageLabels")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"Nums")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(
        nums[3]
            .as_dict()
            .unwrap()
            .get(b"S")
            .unwrap()
            .as_name()
            .unwrap(),
        b"D"
    );
    assert_eq!(
        nums[3]
            .as_dict()
            .unwrap()
            .get(b"St")
            .unwrap()
            .as_i64()
            .unwrap(),
        2
    );
}
