use super::common::*;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use yrs::Doc;

#[tokio::test]
async fn a_frame_under_the_limit_works_and_one_over_it_closes_the_socket() {
    let s = start();
    let token = s.pair("a").await;
    let mut ws = s.ws(&token).await;
    let big = vec![b'x'; 10 * 1024 * 1024];
    let r = ws.request(push_json("big", DOC, &big)).await;
    assert_eq!(r["t"], "ack");
    assert_eq!(r["seq"], 1);
    assert!(s.oversize_closes(&token, 64 * 1024 * 1024 + 1).await);
    let mut again = s.ws(&token).await;
    again.ping().await;
}

#[tokio::test]
async fn a_single_frame_of_53_mb_is_accepted_below_the_64_mb_message_limit() {
    let s = start();
    let token = s.pair("a").await;
    let mut ws = s.ws(&token).await;
    let paste = vec![b'x'; 40 * 1024 * 1024];
    let _ = ws
        .stream
        .send(Message::text(
            json!({"t": "push", "id": "paste", "doc": DOC, "data": B64.encode(&paste)}).to_string(),
        ))
        .await;
    let r = tokio::time::timeout(Duration::from_secs(10), ws.stream.next()).await;
    let ok = matches!(r, Ok(Some(Ok(Message::Text(ref t)))) if t.contains("\"ack\""));
    assert!(ok, "{r:?}");
}

#[tokio::test]
async fn a_client_that_never_reads_is_closed_when_it_lags() {
    let s = start();
    let (ta, tb) = (s.pair("a").await, s.pair("b").await);
    let mut a = s.ws(&ta).await;
    let mut slow = s.ws(&tb).await;
    let da = Doc::new();
    let chunk = "y".repeat(8 * 1024);
    let total = 1500;
    for i in 0..total {
        let at = text(&da).len() as u32;
        let r = a.push_text(&da, &i.to_string(), at, &chunk).await;
        assert_eq!(r["t"], "ack");
    }
    let mut got = 0;
    let closed_early = loop {
        match tokio::time::timeout(Duration::from_secs(3), slow.stream.next()).await {
            Err(_) => break false,
            Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => break true,
            Ok(Some(Ok(Message::Text(_)))) => got += 1,
            Ok(Some(Ok(_))) => {}
        }
    };
    assert!(
        closed_early && got < total,
        "received {got} of {total} frames"
    );
}

#[tokio::test]
async fn frame_over_configured_size_closes_socket() {
    let s = start_with(&[("OBSINK_MAX_FRAME_MIB", "1")]);
    let token = s.pair("a").await;
    let mut ws = s.ws(&token).await;
    let reply = ws.request(push_json("p", DOC, &vec![0; 512 * 1024])).await;
    assert_eq!(reply["t"], "ack");
    assert!(s.oversize_closes(&token, 1024 * 1024 + 1).await);
}

#[tokio::test]
async fn socket_closes_at_the_configured_queue_limit() {
    let s = start_with(&[("OBSINK_MAX_QUEUED_EVENTS", "0")]);
    let mut slow = s.ws(&s.pair("a").await).await;
    let mut writer = s.ws(&s.pair("b").await).await;
    slow.ping().await;
    assert_eq!(writer.request(push_json("p", DOC, b"x")).await["t"], "ack");
    assert!(slow.closed().await);
}
