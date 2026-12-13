//! Dev server previews (port of `api/src/workspace/preview.ts`): https://rv-<id>-<port>.<domain>/ is proxied
//! to <port> inside workspace <id>, through the relay in the container. The Host header is kept; WebSockets
//! (Vite/Next HMR) are passed through; cookies are fenced in (see `cookies`). A server of its own on
//! `WS.preview_port` (3001), started by `server::run` when workspaces are on.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Request, Response, StatusCode, Uri, header};
use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::config::{WS, parse_preview_host};
use super::cookies::{inbound_cookies, known_names, outbound_cookie, remember_names};
use super::runtime::{is_running, relay_address, touch};
use crate::state::AppState;

/// The HTML page of a preview error (`page()` in the TS).
pub fn page(status: u16, title: &str, text: &str) -> String {
    format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title>\
<body style=\"font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#333\">\
<h1 style=\"font-size:20px\">{title}</h1><p>{text}</p><p style=\"color:#888;font-size:13px\">Runverse preview · {status}</p>"
    )
}

/// Where a preview request goes, or the error page to answer.
enum Target {
    Relay { ip: String, port: u16, id: String },
    Page { status: u16, title: &'static str, text: &'static str },
}

fn page_target(status: u16, title: &'static str, text: &'static str) -> Target {
    Target::Page { status, title, text }
}

async fn target(app: &AppState, host: Option<&str>) -> anyhow::Result<Target> {
    let Some((id, port)) = parse_preview_host(host) else {
        return Ok(page_target(404, "Unknown preview address", "This address does not point to a workspace."));
    };
    let link = app.store.get(&id)?;
    let ip = if link.is_some_and(|l| l.kind == "workspace") { relay_address(app, &id) } else { None };
    let Some(ip) = ip else {
        return Ok(page_target(404, "This workspace does not exist", "Its link may have expired or been deleted."));
    };
    if port == 7070 {
        return Ok(page_target(404, "Reserved port", "Port 7070 is used by Runverse itself."));
    }
    if !is_running(app, &id).await? {
        return Ok(page_target(503, "This workspace is asleep", "Open it in Runverse to start it again, then start your dev server."));
    }
    touch(app, &id);
    Ok(Target::Relay { ip, port, id })
}

/// A connection to `port` inside the workspace, through its relay (port 7070; it also reaches servers that
/// only listen on localhost): the relay reads the port on the first line.
async fn relay(ip: &str, port: u16) -> std::io::Result<TcpStream> {
    let mut s = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((ip, 7070)))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "relay timeout"))??;
    s.write_all(format!("{port}\n").as_bytes()).await?;
    Ok(s)
}

type Reply = Response<Body>;

fn html(status: u16, title: &str, text: &str) -> Reply {
    let mut r = Response::new(Body::from(page(status, title, text)));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    r
}

/// The raw refusal of an upgrade (`HTTP/1.1 <code> …\r\nconnection: close`).
fn refuse(status: StatusCode) -> Reply {
    let mut r = Response::new(Body::empty());
    *r.status_mut() = status;
    r.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));
    r
}

/// All values of a header joined as Node does (`, `), if any.
fn joined(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<&str> = headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).collect();
    (!values.is_empty()).then(|| values.join(", "))
}

/// `x-forwarded-host`, `x-forwarded-proto` and `x-forwarded-for`, kept when the visitor's proxy set them.
fn forwarded(headers: &HeaderMap, peer: &SocketAddr) -> [(&'static str, String); 3] {
    [
        ("x-forwarded-host", joined(headers, "x-forwarded-host").or_else(|| joined(headers, "host")).unwrap_or_default()),
        ("x-forwarded-proto", joined(headers, "x-forwarded-proto").unwrap_or_else(|| "http".into())),
        ("x-forwarded-for", joined(headers, "x-forwarded-for").unwrap_or_else(|| peer.ip().to_string())),
    ]
}

fn cookie_lines(headers: &HeaderMap) -> Vec<&str> {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).collect()
}

/// Response headers with cookies fenced in and the preview kept out of search engines. Also returns the
/// cookie names the preview set.
fn outbound_headers(raw: &HeaderMap) -> (HeaderMap, Vec<String>) {
    let mut out = HeaderMap::new();
    let mut names = vec![];
    for (name, value) in raw {
        if name.as_str() == "x-robots-tag" {
            continue;
        }
        if name == header::SET_COOKIE {
            if let Some((line, cookie)) = value.to_str().ok().and_then(outbound_cookie)
                && let Ok(v) = HeaderValue::from_str(&line)
            {
                out.append(name.clone(), v);
                names.push(cookie);
            }
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out.append("x-robots-tag", HeaderValue::from_static("noindex, nofollow"));
    if !WS.app_origin.is_empty()
        && let Ok(v) = HeaderValue::from_str(&format!("frame-ancestors 'self' {}", WS.app_origin))
    {
        out.append(header::CONTENT_SECURITY_POLICY, v);
    }
    (out, names)
}

async fn on_request(app: AppState, peer: SocketAddr, req: Request<Incoming>) -> Reply {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_string);
    let (ip, port, id) = match target(&app, host.as_deref()).await {
        Ok(Target::Relay { ip, port, id }) => (ip, port, id),
        Ok(Target::Page { status, title, text }) => return html(status, title, text),
        Err(_) => return html(502, "Preview unavailable", "Try again in a moment."),
    };
    let Ok(sock) = relay(&ip, port).await else {
        return html(502, "Preview unavailable", "The workspace is not answering. Try again in a moment.");
    };
    let (parts, body) = req.into_parts();
    let mut headers = parts.headers.clone();
    for (k, v) in forwarded(&parts.headers, &peer) {
        if let Ok(v) = HeaderValue::from_str(&v) {
            headers.insert(k, v);
        }
    }
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    headers.remove(header::COOKIE);
    if let Some(c) = inbound_cookies(&cookie_lines(&parts.headers), &known_names(&app, &id, port))
        && let Ok(v) = HeaderValue::from_str(&c)
    {
        headers.insert(header::COOKIE, v);
    }
    let path = parts.uri.path_and_query().map_or("/", |p| p.as_str()).to_string();
    let mut up = Request::new(body);
    *up.method_mut() = parts.method.clone();
    *up.uri_mut() = path.parse().unwrap_or_else(|_| Uri::from_static("/"));
    *up.headers_mut() = headers;

    let closed = || {
        let mut r = Response::new(Body::from(page(502, "Preview unavailable", "The dev server closed the connection.")));
        *r.status_mut() = StatusCode::BAD_GATEWAY;
        r
    };
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake::<_, Incoming>(TokioIo::new(sock)).await else { return closed() };
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let Ok(res) = sender.send_request(up).await else { return closed() };
    if res.headers().get("x-runverse-relay").is_some_and(|v| v.as_bytes() == b"no-server") {
        let mut r = html(
            502,
            &format!("Nothing is running on port {port}"),
            "Start your dev server in the terminal (for example <code>npm run dev</code> or <code>php artisan serve</code>), then reload.",
        );
        r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return r;
    }
    let (rparts, rbody) = res.into_parts();
    let (out_headers, names) = outbound_headers(&rparts.headers);
    remember_names(&app, &id, port, &names);
    // What a preview sends to its visitors counts as data sent to the internet (hosted plans).
    let counted = rbody.map_frame(move |frame| {
        if let Some(data) = frame.data_ref() {
            app.hosted().preview_bytes(&id, data.len() as u64);
        }
        frame
    });
    let mut r = Response::new(Body::new(counted));
    *r.status_mut() = rparts.status;
    *r.headers_mut() = out_headers;
    r
}

/// Node emits 'upgrade' for requests with an Upgrade header and `Connection: upgrade`.
fn wants_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE)
        && headers.get_all(header::CONNECTION).iter().filter_map(|v| v.to_str().ok()).any(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")))
}

/// WebSockets (Vite/Next HMR) are passed through to the dev server: the visitor's headers (cookies fenced
/// in, forwarding headers added), then the bytes both ways.
async fn on_upgrade(app: AppState, peer: SocketAddr, mut req: Request<Incoming>) -> Reply {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_string);
    let (ip, port, id) = match target(&app, host.as_deref()).await {
        Ok(Target::Relay { ip, port, id }) => (ip, port, id),
        _ => return refuse(StatusCode::SERVICE_UNAVAILABLE),
    };
    let Ok(sock) = relay(&ip, port).await else { return refuse(StatusCode::BAD_GATEWAY) };
    let extra = forwarded(req.headers(), &peer);
    let mut headers = HeaderMap::new();
    for (name, value) in req.headers() {
        if !extra.iter().any(|(k, _)| name.as_str() == *k) && name != header::COOKIE {
            headers.append(name.clone(), value.clone());
        }
    }
    if let Some(c) = inbound_cookies(&cookie_lines(req.headers()), &known_names(&app, &id, port))
        && let Ok(v) = HeaderValue::from_str(&c)
    {
        headers.append(header::COOKIE, v);
    }
    for (k, v) in &extra {
        if let Ok(v) = HeaderValue::from_str(v) {
            headers.append(*k, v);
        }
    }
    let path = req.uri().path_and_query().map_or("/", |p| p.as_str()).to_string();
    let mut up = Request::new(Empty::<Bytes>::new());
    *up.method_mut() = req.method().clone();
    *up.uri_mut() = path.parse().unwrap_or_else(|_| Uri::from_static("/"));
    *up.headers_mut() = headers;
    let visitor = hyper::upgrade::on(&mut req);

    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake::<_, Empty<Bytes>>(TokioIo::new(sock)).await else {
        return refuse(StatusCode::BAD_GATEWAY);
    };
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    let Ok(mut res) = sender.send_request(up).await else { return refuse(StatusCode::BAD_GATEWAY) };
    if res.status() != StatusCode::SWITCHING_PROTOCOLS {
        // The dev server refused: its answer goes back as it is.
        let (parts, body) = res.into_parts();
        return Response::from_parts(parts, Body::new(body));
    }
    let server = hyper::upgrade::on(&mut res);
    let mut reply = Response::new(Body::empty());
    *reply.status_mut() = res.status();
    *reply.headers_mut() = res.headers().clone();
    tokio::spawn(async move {
        let (Ok(visitor), Ok(server)) = (visitor.await, server.await) else { return };
        let (mut vr, mut vw) = tokio::io::split(TokioIo::new(visitor));
        let (mut sr, mut sw) = tokio::io::split(TokioIo::new(server));
        let down = async {
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                match sr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        touch(&app, &id);
                        app.hosted().preview_bytes(&id, n as u64);
                        if vw.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        };
        let upstream = async {
            let _ = tokio::io::copy(&mut vr, &mut sw).await;
        };
        // Either side closing ends both.
        tokio::select! { _ = down => {}, _ = upstream => {} }
    });
    reply
}

async fn handle(app: AppState, peer: SocketAddr, req: Request<Incoming>) -> Result<Reply, Infallible> {
    if wants_upgrade(req.headers()) {
        return Ok(on_upgrade(app, peer, req).await);
    }
    Ok(on_request(app, peer, req).await)
}

/// Binds `host:port` and serves previews until the process ends (keep-alive timeout 5 s). Spawns; returns at once.
pub fn start_preview_server(app: &AppState, host: String, port: u16) {
    let weak = app.downgrade();
    tokio::spawn(async move {
        let listener = match TcpListener::bind((host.as_str(), port)).await {
            Ok(l) => l,
            Err(e) => {
                tracing::error!("preview server: cannot listen on {host}:{port}: {e}");
                return;
            }
        };
        loop {
            let Ok((stream, peer)) = listener.accept().await else { continue };
            let Some(app) = weak.upgrade() else { break };
            tokio::spawn(async move {
                let service = service_fn(move |req| handle(app.clone(), peer, req));
                let mut builder = hyper::server::conn::http1::Builder::new();
                // Node's keepAliveTimeout (5 s): hyper's header read timeout also covers an idle connection.
                builder.timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(5));
                let _ = builder.serve_connection(TokioIo::new(stream), service).with_upgrades().await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_headers() {
        let mut raw = HeaderMap::new();
        raw.append("content-type", HeaderValue::from_static("text/html"));
        raw.append("x-robots-tag", HeaderValue::from_static("all"));
        raw.append("set-cookie", HeaderValue::from_static("a=1; Domain=.example.com; Path=/"));
        raw.append("set-cookie", HeaderValue::from_static("kh_ref=x"));
        let (out, names) = outbound_headers(&raw);
        assert_eq!(names, ["a"]);
        assert_eq!(out.get_all("set-cookie").iter().collect::<Vec<_>>(), ["a=1; Path=/"]);
        assert_eq!(out.get_all("x-robots-tag").iter().collect::<Vec<_>>(), ["noindex, nofollow"]);
        assert_eq!(out.get("content-type").unwrap(), "text/html");
    }

    #[test]
    fn forwarding() {
        let mut h = HeaderMap::new();
        h.insert("host", HeaderValue::from_static("rv-abcdefgh-80.example.com"));
        let peer: SocketAddr = "10.0.0.9:5000".parse().unwrap();
        let f = forwarded(&h, &peer);
        assert_eq!(f[0].1, "rv-abcdefgh-80.example.com");
        assert_eq!(f[1].1, "http");
        assert_eq!(f[2].1, "10.0.0.9");
        h.append("x-forwarded-for", HeaderValue::from_static("1.2.3.4"));
        h.append("x-forwarded-for", HeaderValue::from_static("5.6.7.8"));
        assert_eq!(forwarded(&h, &peer)[2].1, "1.2.3.4, 5.6.7.8");
        h.insert("connection", HeaderValue::from_static("keep-alive, Upgrade"));
        assert!(!wants_upgrade(&h));
        h.insert("upgrade", HeaderValue::from_static("websocket"));
        assert!(wants_upgrade(&h));
    }
}
