use vektor_core::blob::bytes_stream;
use vektor_core::files::ingest::{IndexedUpload, NewUpload};
use vektor_core::Error;

use crate::{strings, TestSpace};

fn upload(name: &str, reference_id: Option<&str>) -> NewUpload {
    NewUpload {
        original_name: name.to_owned(),
        reference_id: reference_id.map(str::to_owned),
        mime_type: Some("text/plain".to_owned()),
    }
}

async fn store(space: &TestSpace, name: &str, reference_id: Option<&str>, data: &[u8]) -> IndexedUpload {
    space.files().store_upload(upload(name, reference_id), bytes_stream(data.to_vec())).await.unwrap()
}

/// The part of a PNG that carries its size.
fn png_header(width: u32, height: u32) -> Vec<u8> {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    png.extend(width.to_be_bytes());
    png.extend(height.to_be_bytes());
    png.extend([8, 6, 0, 0, 0]);
    png
}

#[tokio::test]
async fn an_upload_is_stored_by_content_and_indexed() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let stored = store(&space, "Notes.TXT", Some(&id), b"hello").await;
    assert!(stored.key.ends_with(".txt") && stored.url.ends_with(&stored.key));
    assert_eq!(stored.size, 5);
    let bytes = space.platform.blobs.read(space.id(), &stored.key).await.unwrap().unwrap();
    assert_eq!(&bytes[..], b"hello");
    let entry = space.files().get(&stored.key).await.unwrap().unwrap();
    assert_eq!(entry.original_name.as_deref(), Some("Notes.TXT"));
    assert_eq!(entry.reference_id.as_ref(), Some(&id));

    let again = store(&space, "copy.txt", None, b"hello").await;
    assert_eq!(again.key, stored.key);
    let entry = space.files().get(&stored.key).await.unwrap().unwrap();
    assert_eq!(entry.reference_id, Some(id), "the first reference keeps the file");
    let many = space.files().get_many(&[stored.key.clone(), "missing.txt".into()]).await.unwrap();
    assert_eq!(many.into_keys().collect::<Vec<_>>(), [stored.key]);
}

#[tokio::test]
async fn image_dimensions_are_known_from_the_url() {
    let space = TestSpace::new().await;
    let image = store(&space, "photo.png", None, &png_header(640, 480)).await;
    let text = store(&space, "notes.txt", None, b"text").await;
    let size = space.files().image_dimensions(Some(&image.url)).await.unwrap().unwrap();
    assert_eq!((size.width, size.height), (640, 480));
    for url in [Some(text.url.as_str()), Some("https://example.com/photo.png"), None] {
        assert!(space.files().image_dimensions(url).await.unwrap().is_none());
    }
}

#[tokio::test]
async fn unsafe_names_never_reach_the_key() {
    let space = TestSpace::new().await;
    for name in ["evil.sh/../../x", "noextension", "strange.e%xt"] {
        let stored = store(&space, name, None, name.as_bytes()).await;
        assert!(stored.key.ends_with(".bin"), "{name} is stored as {}", stored.key);
    }
    let refused = space.files().store_upload(upload("a.txt", Some("../doc")), bytes_stream(vec![1])).await;
    assert!(matches!(refused, Err(Error::Invalid(_))));
}

#[tokio::test]
async fn deleting_removes_the_file_and_its_index() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let loose = store(&space, "loose.txt", None, b"loose").await.key;
    let owned = store(&space, "owned.txt", Some(&id), b"owned").await.key;

    assert!(space.files().delete(&loose).await.unwrap());
    assert!(!space.files().delete(&loose).await.unwrap());
    space.documents().delete(&id, None).await.unwrap();
    for key in [&loose, &owned] {
        assert!(!space.blob_path(key).exists());
    }
    assert!(space.files().get_many(&strings(&[&loose, &owned])).await.unwrap().is_empty());
}

#[tokio::test]
async fn text_the_core_cannot_read_is_left_to_the_consumer() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    store(&space, "notes.txt", Some(&id), b"plain").await;
    assert!(space.files().claim_text().await.unwrap().is_none(), "plain text is read on upload");

    let scan = png_header(1, 1);
    let upload = || NewUpload { mime_type: None, ..upload("scan.png", Some(&id)) };
    let key = space.files().store_upload(upload(), bytes_stream(scan.clone())).await.unwrap().key;
    assert_eq!(space.files().claim_text().await.unwrap().unwrap().path, key);
    assert!(space.files().claim_text().await.unwrap().is_none(), "a claimed file is not handed out twice");

    space.advance(10 * 60);
    assert_eq!(space.files().claim_text().await.unwrap().unwrap().path, key, "an abandoned claim returns");
    space.files().finish_text(&key, Some("scanned words")).await.unwrap();
    assert!(space.files().next_text_at().await.unwrap().is_none());

    space.files().store_upload(upload(), bytes_stream(scan)).await.unwrap();
    assert!(space.files().next_text_at().await.unwrap().is_none(), "the same content keeps its text");
}

#[tokio::test]
async fn deleting_a_chat_session_removes_its_referenced_files() {
    use vektor_core::ai::chat_sessions::{ChatSessionSource, NewChatSession};

    let space = TestSpace::new().await;
    let session = space
        .chat()
        .create(NewChatSession {
            title: "Bot".into(),
            source: ChatSessionSource::Chat,
            ..Default::default()
        })
        .await
        .unwrap();
    let attached = store(&space, "chat-photo.png", Some(&session.id), &png_header(10, 10)).await;
    let listed = space.files().list_by_reference(&session.id).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].path, attached.key);

    space.chat().delete(&session.id).await.unwrap();
    assert!(!space.blob_path(&attached.key).exists());
    assert!(space.files().get(&attached.key).await.unwrap().is_none());
}
