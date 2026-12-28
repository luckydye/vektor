use vektor_core::acl::permissions::{bot_principal, resource_type::SPACE};
use vektor_core::ai::chat_sessions::{
    ChannelPatch, ChatAccess, ChatRole, ChatSessionSource, ChatSessionState, ChatVisibility,
    NewChatMessage, NewChatSession,
};
use vektor_core::Error;

use crate::TestSpace;

pub fn channel(title: &str) -> NewChatSession {
    NewChatSession {
        title: title.into(),
        source: ChatSessionSource::Chat,
        visibility: ChatVisibility::Space,
        access: ChatAccess::Viewer,
        role_prompt: None,
        avatar: None,
        node: None,
        node_agent: None,
        managed_by: None,
        parent_session_id: None,
        thread_root_seq: None,
        runs_on_machine: false,
    }
}

fn from(author: &str, content: &str) -> NewChatMessage {
    NewChatMessage { author_id: Some(author.into()), ..NewChatMessage::new(ChatRole::User, content) }
}

async fn contents(space: &TestSpace, session_id: &str) -> Vec<String> {
    let messages = space.chat().messages(session_id, None, 50).await.unwrap();
    messages.into_iter().map(|message| message.content).collect()
}

#[tokio::test]
async fn unread_counts_leave_out_your_own_messages() {
    let space = TestSpace::new().await;
    let id = space.chat().create(channel("General")).await.unwrap().id;
    let private = NewChatSession { visibility: ChatVisibility::Private, ..channel("Mine") };
    space.chat().create(private).await.unwrap();
    space.chat().append(&id, vec![from("user_1", "one"), from("user_1", "two")]).await.unwrap();

    let unread = |viewer: &'static str| {
        let space = &space;
        async move {
            let channels = space.chat().channels(viewer).await.unwrap();
            let titles: Vec<_> = channels.iter().map(|c| c.session.title.as_str()).collect();
            let visible: &[&str] = if viewer == "user_1" { &["General", "Mine"] } else { &["General"] };
            assert_eq!(titles, visible, "a private session is listed for its creator only");
            assert_eq!(channels[0].last_message_preview.as_deref(), Some("two"));
            channels[0].unread_count
        }
    };
    assert_eq!((unread("user_1").await, unread("user_2").await), (0, 2));
    let read = space.chat().mark_read(&id, "user_2", None).await.unwrap();
    assert_eq!(unread("user_2").await, 0);
    space.chat().mark_read(&id, "user_2", Some(read - 1)).await.unwrap();
    assert_eq!(unread("user_2").await, 0, "reading never goes backwards");
}

#[tokio::test]
async fn messages_page_backwards_and_can_be_reverted() {
    let space = TestSpace::new().await;
    let id = space.chat().create(channel("General")).await.unwrap().id;
    let pending = NewChatMessage { pending: true, ..NewChatMessage::new(ChatRole::Assistant, "d") };
    let hidden = NewChatMessage { visible: false, ..from("user_1", "c") };
    let messages = vec![from("user_1", "a"), from("user_1", "b"), hidden, pending];
    let seqs = space.chat().append(&id, messages).await.unwrap();

    assert_eq!(contents(&space, &id).await, ["a", "b"]);
    let page = space.chat().messages(&id, Some(seqs[1]), 1).await.unwrap();
    assert_eq!(page[0].seq, seqs[0]);
    assert_eq!(space.chat().messages_after(&id, seqs[0]).await.unwrap().len(), 2);
    assert_eq!(space.chat().last_user_seq(&id).await.unwrap(), seqs[2]);
    space.chat().settle_pending(&id).await.unwrap();
    assert_eq!(contents(&space, &id).await, ["a", "b", "d"]);

    space.chat().revert(&id, seqs[1]).await.unwrap();
    assert_eq!(contents(&space, &id).await, ["a"]);
    assert!(space.chat().message(&id, seqs[1]).await.unwrap().is_none());
    assert!(space.chat().message(&id, seqs[0]).await.unwrap().is_some());
}

#[tokio::test]
async fn tool_results_and_bot_chatter_are_recognised_by_their_metadata() {
    let space = TestSpace::new().await;
    let id = space.chat().create(channel("Bots")).await.unwrap().id;
    let mut result = NewChatMessage::new(ChatRole::Tool, "done");
    result.metadata.tool_call_id = Some("call_1".into());
    let mut bot = from("bot:chat_1", "ping");
    bot.metadata.from_bot = Some("chat_1".into());
    let messages = vec![result, bot.clone(), from("user_1", "stop"), bot.clone(), bot];
    space.chat().append(&id, messages).await.unwrap();

    let found = space.chat().messages_for_tool_call(&id, "call_1").await.unwrap();
    assert_eq!(found.iter().map(|message| message.content.as_str()).collect::<Vec<_>>(), ["done"]);
    assert!(space.chat().messages_for_tool_call(&id, "call").await.unwrap().is_empty());
    assert_eq!(space.chat().count_consecutive_bot_messages(&id).await.unwrap(), 2);
}

#[tokio::test]
async fn a_channel_carries_a_grant_for_its_bot() {
    let space = TestSpace::new().await;
    let id = space.chat().create(channel("Helper")).await.unwrap().id;
    let permission = || async {
        let grants = space.access().of_user(&bot_principal(&id), &[], Some(SPACE)).await.unwrap();
        grants.into_iter().map(|grant| grant.permission).collect::<Vec<_>>()
    };
    assert_eq!(permission().await, ["viewer"]);
    let patch = ChannelPatch {
        title: Some("Editor".into()),
        access: Some(ChatAccess::Editor),
        role_prompt: Some(Some("Be brief".into())),
        ..Default::default()
    };
    space.chat().update_channel(&id, patch).await.unwrap();
    assert_eq!(permission().await, ["editor"]);
    let updated = space.chat().get(&id).await.unwrap().unwrap();
    assert_eq!((updated.title.as_str(), updated.role_prompt.as_deref()), ("Editor", Some("Be brief")));

    space.chat().delete(&id).await.unwrap();
    assert!(permission().await.is_empty());
}

#[tokio::test]
async fn deleting_a_channel_takes_its_threads_and_bots() {
    let space = TestSpace::new().await;
    let parent = space.chat().create(channel("Parent")).await.unwrap().id;
    let root = space.chat().append(&parent, vec![from("user_1", "start")]).await.unwrap()[0];
    let thread = NewChatSession {
        parent_session_id: Some(parent.clone()),
        thread_root_seq: Some(root),
        ..channel("Thread")
    };
    let thread = space.chat().create(thread).await.unwrap().id;
    space.chat().append(&thread, vec![from("user_2", "reply")]).await.unwrap();
    let managed = NewChatSession { managed_by: Some(parent.clone()), ..channel("Managed") };
    let managed = space.chat().create(managed).await.unwrap().id;
    let kept = space.chat().create(channel("Kept")).await.unwrap().id;

    let threads = space.chat().threads(&parent).await.unwrap();
    assert_eq!((threads[0].session.id.as_str(), threads[0].message_count), (thread.as_str(), 1));
    assert_eq!(space.chat().count_managed_bots(&parent).await.unwrap(), 1);
    assert_eq!(space.chat().count_channels_created_by("user_1").await.unwrap(), 3);

    let archive = ChannelPatch { archived: Some(true), ..Default::default() };
    space.chat().update_channel(&parent, archive).await.unwrap();
    assert!(space.chat().is_archived(false, Some(&parent)).await.unwrap());
    assert!(!space.chat().is_archived(false, None).await.unwrap());

    let mut deleted = space.chat().delete(&parent).await.unwrap();
    deleted.sort();
    let mut expected = vec![parent, thread.clone(), managed];
    expected.sort();
    assert_eq!(deleted, expected);
    assert!(space.chat().get(&kept).await.unwrap().is_some());
    let late = space.chat().append(&thread, vec![from("user_1", "late")]).await;
    assert!(matches!(late, Err(Error::NotFound(_))));
}

#[tokio::test]
async fn a_shell_snapshot_lives_as_long_as_its_chat() {
    let space = TestSpace::new().await;
    let parent = space.chat().create(channel("Parent")).await.unwrap().id;
    let managed = NewChatSession { managed_by: Some(parent.clone()), ..channel("Managed") };
    let managed = space.chat().create(managed).await.unwrap().id;
    assert_eq!(space.chat().shell_snapshot(&parent).await.unwrap(), None);

    for id in [&parent, &managed] {
        space.chat().save_shell_snapshot(id, b"first".to_vec()).await.unwrap();
        space.chat().save_shell_snapshot(id, id.as_bytes().to_vec()).await.unwrap();
        assert_eq!(space.chat().shell_snapshot(id).await.unwrap().as_deref(), Some(id.as_bytes()));
    }

    space.chat().delete(&parent).await.unwrap();
    for id in [&parent, &managed] {
        assert_eq!(space.chat().shell_snapshot(id).await.unwrap(), None);
        let late = space.chat().save_shell_snapshot(id, b"late".to_vec()).await;
        assert!(matches!(late, Err(Error::NotFound(_))));
    }
}

#[tokio::test]
async fn an_interrupted_answer_is_resumed_twice_and_then_given_up() {
    let space = TestSpace::new().await;
    let id = space.chat().create(channel("Agent")).await.unwrap().id;
    let answered = space.chat().create(channel("Answered")).await.unwrap().id;
    let seq = space.chat().append(&answered, vec![from("user_1", "done?")]).await.unwrap()[0];
    let state = ChatSessionState { replied_through_seq: Some(seq), ..Default::default() };
    space.chat().update_state(&answered, &state).await.unwrap();
    let seq = space.chat().append(&id, vec![from("user_1", "question")]).await.unwrap()[0];

    for _ in 0..2 {
        assert_eq!(space.chat().restore_interrupted("Continue").await.unwrap(), [id.clone()]);
    }
    assert_eq!(contents(&space, &id).await, ["question"]);
    assert!(space.chat().restore_interrupted("Continue").await.unwrap().is_empty());
    let last = space.chat().messages(&id, None, 1).await.unwrap().remove(0);
    assert_eq!((last.role, last.metadata.is_error), (ChatRole::Assistant, Some(true)));
    assert_eq!(space.chat().get(&id).await.unwrap().unwrap().replied_through_seq, seq);
    assert!(space.chat().restore_interrupted("Continue").await.unwrap().is_empty());
}
