//! Link previews: title, description and picture of a web page.

use crate::{classify::ext_for_mime, store::{AssetInfo, Store}};
use reqwest::{header, Client, Response};
use scraper::{Html, Selector};
use serde::Serialize;
use std::{net::IpAddr, time::Duration};
use url::{Host, Url};

const MAX_HTML: usize = 2 * 1024 * 1024;
const MAX_IMAGE: usize = 15 * 1024 * 1024;
const MAX_FILE: usize = 100 * 1024 * 1024;

#[derive(Serialize, Default)]
pub struct LinkMeta {
    pub url: String,
    pub title: String,
    pub desc: String,
    pub site: String,
    pub image: Option<AssetInfo>,
    pub icon: Option<AssetInfo>,
    /// Set when the URL is itself an image or a PDF rather than a page.
    pub file: Option<AssetInfo>,
}

pub fn client() -> Client {
    Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) RefCanvas/0.1")
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(25))
        .build()
        .expect("http client")
}

fn web_url(s: &str) -> Result<Url, String> {
    let u = Url::parse(s).map_err(|e| e.to_string())?;
    if matches!(u.scheme(), "http" | "https") { Ok(u) } else { Err("scheme".into()) }
}

fn is_private(u: &Url) -> bool {
    match u.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified(),
        Some(Host::Ipv6(ip)) => match ip.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4).is_loopback() || v4.is_private() || v4.is_link_local(),
            None => ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        },
        Some(Host::Domain(d)) => d == "localhost" || d.ends_with(".localhost") || !d.contains('.'),
        None => true,
    }
}

async fn body(mut r: Response, max: usize, truncate: bool) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(c) = r.chunk().await.ok()? {
        out.extend_from_slice(&c);
        if out.len() > max {
            if !truncate {
                return None;
            }
            out.truncate(max);
            break;
        }
    }
    Some(out)
}

fn mime_of(r: &Response) -> String {
    r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase()
}

fn file_name(u: &Url, ext: &str) -> String {
    let last = u.path_segments().and_then(|s| s.last()).unwrap_or("");
    let last = percent_encoding::percent_decode_str(last).decode_utf8_lossy().into_owned();
    let stem = std::path::Path::new(&last).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    format!("{}.{ext}", if stem.is_empty() { "image".into() } else { stem })
}

#[derive(Default, Debug, PartialEq)]
struct Page {
    title: String,
    desc: String,
    site: String,
    image: Option<String>,
    icon: Option<String>,
}

fn parse(html: &str) -> Page {
    let doc = Html::parse_document(html);
    let meta = |keys: &[&str]| -> Option<String> {
        let sel = Selector::parse("meta[content]").unwrap();
        keys.iter().find_map(|k| {
            doc.select(&sel).find_map(|m| {
                let e = m.value();
                let name = e.attr("property").or_else(|| e.attr("name"))?;
                let v = e.attr("content")?.trim();
                (name.eq_ignore_ascii_case(k) && !v.is_empty()).then(|| v.to_string())
            })
        })
    };
    let clip = |s: String, n: usize| s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(n).collect::<String>();
    let title = meta(&["og:title", "twitter:title"])
        .or_else(|| doc.select(&Selector::parse("title").unwrap()).next().map(|t| t.text().collect()))
        .unwrap_or_default();
    let icon = doc.select(&Selector::parse("link[rel][href]").unwrap()).find_map(|l| {
        let rel = l.value().attr("rel")?.to_lowercase();
        rel.split_whitespace().any(|r| r == "icon" || r == "apple-touch-icon").then(|| l.value().attr("href").map(String::from))?
    });
    Page {
        title: clip(title, 300),
        desc: clip(meta(&["og:description", "description", "twitter:description"]).unwrap_or_default(), 600),
        site: clip(meta(&["og:site_name"]).unwrap_or_default(), 100),
        image: meta(&["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"]),
        icon,
    }
}

fn charset(mime: &str, html: &[u8]) -> &'static encoding_rs::Encoding {
    let find = |s: &str| {
        let i = s.find("charset=")? + 8;
        let label: String = s[i..].trim_start_matches(['"', '\'']).chars().take_while(|c| c.is_ascii_alphanumeric() || "-_".contains(*c)).collect();
        encoding_rs::Encoding::for_label(label.as_bytes())
    };
    let head = String::from_utf8_lossy(&html[..html.len().min(4096)]).to_lowercase();
    find(mime).or_else(|| find(&head)).unwrap_or(encoding_rs::UTF_8)
}

async fn fetch_image(c: &Client, store: &Store, page: &Url, href: &str) -> Option<AssetInfo> {
    let u = page.join(href).ok()?;
    let u = web_url(u.as_str()).ok()?;
    // A public page must not be able to make us call devices on the local network.
    if is_private(&u) && !is_private(page) {
        return None;
    }
    let r = c.get(u.clone()).header(header::REFERER, page.as_str()).send().await.ok()?.error_for_status().ok()?;
    let ext = ext_for_mime(&mime_of(&r)).filter(|e| crate::classify::classify(e).0 == "image")?;
    let bytes = body(r, MAX_IMAGE, false).await?;
    store.add_bytes(&file_name(&u, ext), &bytes).ok()
}

/// Title and picture through the site's oEmbed endpoint, which is more reliable than
/// scraping for the big video sites.
fn oembed(u: &Url) -> Option<Url> {
    let host = u.host_str()?.trim_start_matches("www.").trim_start_matches("m.");
    let api = match host {
        "youtube.com" | "youtu.be" | "music.youtube.com" => "https://www.youtube.com/oembed?format=json",
        "vimeo.com" => "https://vimeo.com/api/oembed.json",
        _ => return None,
    };
    let mut api = Url::parse(api).ok()?;
    api.query_pairs_mut().append_pair("url", u.as_str());
    Some(api)
}

pub async fn fetch(c: &Client, store: &Store, url: &str) -> Result<LinkMeta, String> {
    let u = web_url(url)?;
    let mut out = LinkMeta { url: u.to_string(), ..Default::default() };

    if let Some(api) = oembed(&u) {
        if let Some(v) = async {
            let r = c.get(api).send().await.ok()?.error_for_status().ok()?;
            serde_json::from_slice::<serde_json::Value>(&body(r, MAX_HTML, false).await?).ok()
        }
        .await
        {
            let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
            out.title = s("title");
            out.desc = s("author_name");
            out.site = s("provider_name");
            if let Some(img) = v["thumbnail_url"].as_str() {
                out.image = fetch_image(c, store, &u, img).await;
            }
            return Ok(out);
        }
    }

    let r = c
        .get(u.clone())
        .header(header::ACCEPT, "text/html,application/xhtml+xml,image/*,*/*;q=0.8")
        .header(header::ACCEPT_LANGUAGE, "ar,en;q=0.8")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.without_url().to_string())?;
    let mime = mime_of(&r);
    let page_url = r.url().clone();
    if let Some(ext) = ext_for_mime(&mime).filter(|e| matches!(crate::classify::classify(e).0, "image" | "pdf")) {
        let bytes = body(r, MAX_FILE, false).await.ok_or("too large")?;
        out.file = Some(store.add_bytes(&file_name(&page_url, ext), &bytes).map_err(|e| e.to_string())?);
        return Ok(out);
    }
    if !mime.contains("html") {
        return Ok(out);
    }
    let html = body(r, MAX_HTML, true).await.ok_or("read")?;
    let page = parse(&charset(&mime, &html).decode(&html).0);
    out.title = page.title;
    out.desc = page.desc;
    out.site = page.site;
    let icon_href = page.icon.unwrap_or_else(|| "/favicon.ico".into());
    let picture = async {
        match &page.image {
            Some(i) => fetch_image(c, store, &page_url, i).await,
            None => None,
        }
    };
    (out.image, out.icon) = tokio::join!(picture, fetch_image(c, store, &page_url, &icon_href));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_open_graph_and_falls_back_to_plain_tags() {
        let p = parse(
            r#"<html><head><title>Plain</title><meta name="description" content=" a
            b "><meta property="og:title" content="عنوان &amp; OG"><meta property="og:image" content="/i.png">
            <link rel="shortcut icon" href="f.ico"></head></html>"#,
        );
        assert_eq!(p.title, "عنوان & OG");
        assert_eq!(p.desc, "a b");
        assert_eq!(p.image.as_deref(), Some("/i.png"));
        assert_eq!(p.icon.as_deref(), Some("f.ico"));
        assert_eq!(parse("<title>Plain</title>").title, "Plain");
    }

    #[test]
    fn detects_legacy_arabic_pages() {
        assert_eq!(charset("text/html", b"<meta charset=\"windows-1256\">").name(), "windows-1256");
        assert_eq!(charset("text/html; charset=utf-8", b"").name(), "UTF-8");
    }

    #[test]
    fn private_hosts() {
        let p = |s: &str| is_private(&Url::parse(s).unwrap());
        assert!(p("http://192.168.1.1/a") && p("http://localhost/") && p("http://[::1]/") && p("http://router/"));
        assert!(!p("https://example.com/a.png"));
        assert!(web_url("file:///c:/x").is_err());
    }
}
