//! Shared clipboard image sniffing, local file loading, HTML image extraction,
//! and file-metadata text suppression for desktop paste handlers.

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

/// Maximum number of images resolved from file URLs or HTML fragments in one paste
/// (one above DeepBot's `CHAT_IMAGE_LIMIT = 3` so excess pastes trigger its limit message).
pub(super) const MAX_FILE_IMAGES: usize = 4;

/// Maximum number of clipboard file URIs probed per paste event.
pub(super) const MAX_URI_SCAN: usize = 32;

/// Maximum encoded image size accepted from the clipboard or local image files.
pub(super) const MAX_IMAGE_BYTES: usize = nsh_core::platform::clipboard::MAX_IMAGE_BYTES;

/// Classification of image bytes for chat attachment pasting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ImageKind {
    /// Already in a format DeepBot accepts directly (`image/png`, `image/jpeg`, `image/webp`).
    Direct(&'static str),
    /// Supported image format that should be converted to PNG before handing to JS.
    Convertible,
}

/// Outcome of probing a local clipboard file path as an image attachment.
#[derive(Debug, PartialEq)]
pub(super) enum LocalImageProbe {
    /// Successfully loaded (and converted if needed) into a `PastedFile`.
    Loaded(nsh_core::PastedFile),
    /// Confirmed not to be a supported image file (directory, `.txt`, `.pdf`, etc.).
    NotImage,
    /// Looks like an image or could not be accessed/decoded (missing, unreadable, oversized).
    Unreadable,
}

/// An embedded or local-file image reference extracted from pasted HTML.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HtmlImageSource {
    /// Decoded bytes from a `data:image/...;base64,...` URI.
    DataUri(Vec<u8>),
    /// A `file://...` URI referenced by `<img src="...">`.
    FileUri(String),
}

/// Sniffs `header` magic bytes to determine whether the payload is a direct chat image
/// or a convertible image format.
pub(super) fn sniff_kind(header: &[u8]) -> Option<ImageKind> {
    if header.len() >= 8 && header.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(ImageKind::Direct("image/png"));
    }
    if header.len() >= 3 && header[0] == 0xff && header[1] == 0xd8 && header[2] == 0xff {
        return Some(ImageKind::Direct("image/jpeg"));
    }
    if header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return Some(ImageKind::Direct("image/webp"));
    }
    if header.len() >= 6 && (header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a")) {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 2 && &header[0..2] == b"BM" {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 4 && (header.starts_with(b"II*\0") || header.starts_with(b"MM\0*")) {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 12
        && &header[4..8] == b"ftyp"
        && matches!(
            &header[8..12],
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" | b"heif" | b"avif" | b"avis"
        )
    {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 4 && &header[0..4] == b"\0\0\x01\0" {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 4 && &header[0..4] == b"icns" {
        return Some(ImageKind::Convertible);
    }
    if header.len() >= 12 && header.starts_with(b"\0\0\0\x0cjP  \r\n\x87\n") {
        return Some(ImageKind::Convertible);
    }
    None
}

/// Normalizes encoded image `bytes` into a PNG, JPEG, or WebP `PastedFile`,
/// invoking `convert_to_png` for convertible or platform-decoded formats.
pub(super) fn normalize_image_bytes(
    bytes: Vec<u8>,
    name_hint: Option<&str>,
    convert_to_png: impl FnOnce(&[u8]) -> Option<Vec<u8>>,
) -> Option<nsh_core::PastedFile> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let hint = name_hint.filter(|s| !s.trim().is_empty()).unwrap_or("image");
    if let Some(ImageKind::Direct(mime)) = sniff_kind(&bytes) {
        let name = nsh_core::picker::file_name(hint, mime);
        return Some(nsh_core::PastedFile::new(name, mime, bytes));
    }
    let png = convert_to_png(&bytes)?;
    if png.is_empty()
        || png.len() > MAX_IMAGE_BYTES
        || !matches!(sniff_kind(&png), Some(ImageKind::Direct("image/png")))
    {
        return None;
    }
    let name = nsh_core::picker::file_name(hint, "image/png");
    Some(nsh_core::PastedFile::new(name, "image/png", png))
}

/// Reads a local file using the macOS paste handler's image signature check.
#[cfg(any(target_os = "macos", test))]
pub(super) fn read_local_image(
    path: &Path,
    convert_to_png: impl FnOnce(&[u8]) -> Option<Vec<u8>>,
) -> LocalImageProbe {
    read_local_image_with(
        path,
        Some(|header| sniff_kind(header).is_some()),
        |bytes, name| normalize_image_bytes(bytes, name, convert_to_png),
    )
}

/// Reads only bounded, regular local files and lets the platform try its image decoders.
pub(super) fn read_local_image_with(
    path: &Path,
    check_header: Option<fn(&[u8]) -> bool>,
    normalize: impl FnOnce(Vec<u8>, Option<&str>) -> Option<nsh_core::PastedFile>,
) -> LocalImageProbe {
    let Ok(meta) = std::fs::metadata(path) else {
        return LocalImageProbe::Unreadable;
    };
    if !meta.is_file() || meta.len() == 0 {
        return LocalImageProbe::NotImage;
    }
    let Ok(file) = File::open(path) else {
        return LocalImageProbe::Unreadable;
    };
    let mut file = file.take(MAX_IMAGE_BYTES as u64 + 1);
    let mut header = [0; 64];
    let header = if let Some(check) = check_header {
        let Ok(length) = file.read(&mut header) else {
            return LocalImageProbe::Unreadable;
        };
        if !check(&header[..length]) {
            return LocalImageProbe::NotImage;
        }
        &header[..length]
    } else {
        &[]
    };
    if meta.len() > MAX_IMAGE_BYTES as u64 {
        return LocalImageProbe::Unreadable;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    bytes.extend_from_slice(header);
    if file.read_to_end(&mut bytes).is_err() || bytes.len() > MAX_IMAGE_BYTES {
        return LocalImageProbe::Unreadable;
    }
    let recognizable = sniff_kind(&bytes).is_some();
    let name_hint = path.file_name().and_then(|n| n.to_str());
    match normalize(bytes, name_hint) {
        Some(pasted) => LocalImageProbe::Loaded(pasted),
        None if recognizable => LocalImageProbe::Unreadable,
        None => LocalImageProbe::NotImage,
    }
}

/// Parses a local `file:///` or `file://localhost/` URI into a local filesystem `PathBuf`.
pub(super) fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let prefix = uri.get(..7)?;
    if !prefix.eq_ignore_ascii_case("file://") {
        return None;
    }
    let after_scheme = &uri[7..];
    let (authority, rest) = after_scheme.split_once('/')?;
    if !authority.is_empty() && !authority.eq_ignore_ascii_case("localhost") {
        return None;
    }
    let raw_path = rest.split(['?', '#']).next()?;
    let mut decoded = Vec::with_capacity(raw_path.len() + 1);
    decoded.push(b'/');
    let bytes = raw_path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            let byte = (hi << 4) | lo;
            if byte == 0 {
                return None;
            }
            decoded.push(byte);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    bytes_to_path(decoded)
}

#[cfg(unix)]
fn bytes_to_path(bytes: Vec<u8>) -> Option<PathBuf> {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};
    Some(PathBuf::from(OsString::from_vec(bytes)))
}

#[cfg(not(unix))]
fn bytes_to_path(bytes: Vec<u8>) -> Option<PathBuf> {
    String::from_utf8(bytes).ok().map(PathBuf::from)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Extracts `data:image/...;base64,...` and `file://...` image sources from `<img ...>` tags in `html`.
pub(super) fn extract_html_image_sources(html: &str) -> Vec<HtmlImageSource> {
    let mut out = Vec::new();
    let mut seen_uris = Vec::<String>::new();
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0;
    while out.len() < MAX_FILE_IMAGES {
        let Some(rel_start) = lower[cursor..].find("<img") else {
            break;
        };
        let tag_start = cursor + rel_start;
        let next_after_img = tag_start + 4;
        if let Some(next_byte) = html.as_bytes().get(next_after_img)
            && !next_byte.is_ascii_whitespace()
            && *next_byte != b'>'
            && *next_byte != b'/'
        {
            cursor = next_after_img;
            continue;
        }
        let Some(rel_end) = lower[next_after_img..].find('>') else {
            break;
        };
        let tag_end = next_after_img + rel_end;
        let tag = &html[tag_start..tag_end];
        let tag_lower = &lower[tag_start..tag_end];
        cursor = tag_end + 1;

        let Some(src) = extract_img_src(tag, tag_lower) else {
            continue;
        };
        let src = src.trim().replace("&amp;", "&");
        if src.is_empty() || seen_uris.iter().any(|existing| existing == &src) {
            continue;
        }
        seen_uris.push(src.clone());

        if let Some(bytes) = decode_html_data_image(&src) {
            out.push(HtmlImageSource::DataUri(bytes));
        } else if src
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
        {
            out.push(HtmlImageSource::FileUri(src));
        }
    }
    out
}

fn extract_img_src<'a>(tag: &'a str, tag_lower: &str) -> Option<&'a str> {
    let mut offset = 0;
    while let Some(rel) = tag_lower[offset..].find("src") {
        let pos = offset + rel;
        let before_ok = pos == 0
            || tag_lower
                .as_bytes()
                .get(pos - 1)
                .is_some_and(u8::is_ascii_whitespace);
        let mut after = pos + 3;
        while tag_lower
            .as_bytes()
            .get(after)
            .is_some_and(u8::is_ascii_whitespace)
        {
            after += 1;
        }
        if !before_ok || tag_lower.as_bytes().get(after) != Some(&b'=') {
            offset = pos + 3;
            continue;
        }
        after += 1;
        while tag_lower
            .as_bytes()
            .get(after)
            .is_some_and(u8::is_ascii_whitespace)
        {
            after += 1;
        }
        let quote = match tag.as_bytes().get(after).copied() {
            Some(q @ (b'"' | b'\'')) => Some(q),
            _ => None,
        };
        if let Some(q) = quote {
            let start = after + 1;
            let rest = &tag[start..];
            let end = rest.find(q as char)?;
            return Some(&rest[..end]);
        }
        let rest = &tag[after..];
        let end = rest
            .find(|c: char| c.is_ascii_whitespace() || c == '>')
            .unwrap_or(rest.len());
        return Some(&rest[..end]);
    }
    None
}

fn decode_html_data_image(src: &str) -> Option<Vec<u8>> {
    if !src
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        return None;
    }
    let (meta, payload) = src[5..].split_once(',')?;
    let mut parts = meta.split(';').map(str::trim);
    let mime = parts.next()?.to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return None;
    }
    if !parts.any(|p| p.eq_ignore_ascii_case("base64")) {
        return None;
    }
    // Check decoded upper bound before allocating/decoding base64.
    if payload.len() / 4 * 3 > MAX_IMAGE_BYTES + 16 {
        return None;
    }
    let normalized = format!("data:{mime};base64,{payload}");
    let (_, bytes) = nsh_core::platform::clipboard::decode_data_uri(&normalized)?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    Some(bytes)
}

/// Returns `true` when `text` is empty or consists solely of filenames, paths, or `file:` URIs
/// corresponding to the resolved image files (`paths` / `uris`).
pub(super) fn is_file_metadata_text(text: &str, paths: &[PathBuf], uris: &[String]) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    if paths.is_empty() && uris.is_empty() {
        return false;
    }
    let mut lines = trimmed
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .peekable();
    if lines.peek().is_none() {
        return true;
    }
    lines.all(|line| {
        let candidate = strip_matching_quotes(line);
        let matches_path = paths.iter().any(|path| {
            let full = path.to_string_lossy();
            let base = path
                .file_name()
                .map(|name| name.to_string_lossy())
                .unwrap_or_default();
            candidate == full.as_ref() || (!base.is_empty() && candidate == base.as_ref())
        });
        let matches_uri = uris.iter().any(|uri| candidate == uri);
        let matches_decoded_uri = file_uri_to_path(candidate)
            .is_some_and(|decoded| paths.iter().any(|path| path == &decoded));
        matches_path || matches_uri || matches_decoded_uri
    })
}

fn strip_matching_quotes(s: &str) -> &str {
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG_1X1: &[u8] = &[
        0x89, b'P', b'N', b'G', 13, 10, 26, 10, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0, 1, 0,
        0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 10, b'I', b'D', b'A', b'T', 0x78,
        0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, b'I', b'E', b'N',
        b'D', 0xae, 0x42, 0x60, 0x82,
    ];
    const JPEG_HEADER: &[u8] = &[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, b'J', b'F', b'I', b'F'];

    fn fake_png_converter(_bytes: &[u8]) -> Option<Vec<u8>> {
        Some(PNG_1X1.to_vec())
    }

    #[test]
    fn sniffs_direct_and_convertible_headers() {
        assert_eq!(sniff_kind(PNG_1X1), Some(ImageKind::Direct("image/png")));
        assert_eq!(
            sniff_kind(JPEG_HEADER),
            Some(ImageKind::Direct("image/jpeg"))
        );
        assert_eq!(
            sniff_kind(b"RIFF\x24\0\0\0WEBP"),
            Some(ImageKind::Direct("image/webp"))
        );
        assert_eq!(sniff_kind(b"GIF89a\x01\0\x01\0"), Some(ImageKind::Convertible));
        assert_eq!(sniff_kind(b"GIF87a\x01\0\x01\0"), Some(ImageKind::Convertible));
        assert_eq!(sniff_kind(b"BM\x3e\0\0\0"), Some(ImageKind::Convertible));
        assert_eq!(sniff_kind(b"II*\0\x08\0\0\0"), Some(ImageKind::Convertible));
        assert_eq!(sniff_kind(b"MM\0*\0\0\0\x08"), Some(ImageKind::Convertible));
        assert_eq!(
            sniff_kind(b"\0\0\0\x18ftypheic\0\0\0\0"),
            Some(ImageKind::Convertible)
        );
        assert_eq!(
            sniff_kind(b"\0\0\0\x18ftypavif\0\0\0\0"),
            Some(ImageKind::Convertible)
        );
        assert_eq!(sniff_kind(b"\0\0\x01\0\x01\0"), Some(ImageKind::Convertible));
        assert_eq!(sniff_kind(b"icns\0\0\0\x20"), Some(ImageKind::Convertible));
        assert_eq!(
            sniff_kind(b"\0\0\0\x0cjP  \r\n\x87\n"),
            Some(ImageKind::Convertible)
        );
        assert_eq!(sniff_kind(b"%PDF-1.7"), None);
        assert_eq!(sniff_kind(b"plain text"), None);
    }

    #[test]
    fn reads_local_images_including_extensionless_and_wechat_pic() {
        let dir = std::env::temp_dir().join(format!("deepbot-paste-img-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let png_path = dir.join("shot.png");
        std::fs::write(&png_path, PNG_1X1).unwrap();
        let LocalImageProbe::Loaded(png) = read_local_image(&png_path, fake_png_converter) else {
            panic!("expected png to load");
        };
        assert_eq!(png.mime, "image/png");
        assert_eq!(png.name, "shot.png");
        assert_eq!(png.data, PNG_1X1);

        let pic_path = dir.join("wx_thumb.pic");
        std::fs::write(&pic_path, JPEG_HEADER).unwrap();
        let LocalImageProbe::Loaded(pic) = read_local_image(&pic_path, fake_png_converter) else {
            panic!("expected .pic JPEG to load");
        };
        assert_eq!(pic.mime, "image/jpeg");
        assert_eq!(pic.name, "wx_thumb.jpg");

        let no_ext_path = dir.join("clipboard_item");
        std::fs::write(&no_ext_path, PNG_1X1).unwrap();
        let LocalImageProbe::Loaded(no_ext) = read_local_image(&no_ext_path, fake_png_converter)
        else {
            panic!("expected extensionless PNG to load");
        };
        assert_eq!(no_ext.mime, "image/png");
        assert_eq!(no_ext.name, "clipboard_item.png");

        let gif_path = dir.join("anim.gif");
        std::fs::write(&gif_path, b"GIF89a\x01\0\x01\0").unwrap();
        let LocalImageProbe::Loaded(gif) = read_local_image(&gif_path, fake_png_converter) else {
            panic!("expected gif to convert to png");
        };
        assert_eq!(gif.mime, "image/png");
        assert_eq!(gif.name, "anim.png");
        assert_eq!(gif.data, PNG_1X1);

        let pdf_path = dir.join("doc.pdf");
        std::fs::write(&pdf_path, b"%PDF-1.7\n").unwrap();
        assert_eq!(
            read_local_image(&pdf_path, fake_png_converter),
            LocalImageProbe::NotImage
        );
        assert_eq!(
            read_local_image(&dir, fake_png_converter),
            LocalImageProbe::NotImage
        );
        assert_eq!(
            read_local_image(&dir.join("missing.png"), fake_png_converter),
            LocalImageProbe::Unreadable
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_local_file_uris() {
        assert_eq!(
            file_uri_to_path("file:///tmp/my%20shot%20%E5%9B%BE.png").as_deref(),
            Some(Path::new("/tmp/my shot 图.png"))
        );
        assert_eq!(
            file_uri_to_path("FILE://localhost/tmp/a.jpg?x=1#frag").as_deref(),
            Some(Path::new("/tmp/a.jpg"))
        );
        assert_eq!(file_uri_to_path("file://server/share/a.png"), None);
        assert_eq!(file_uri_to_path("file:///tmp/bad%00.png"), None);
        assert_eq!(file_uri_to_path("https://example.com/a.png"), None);
    }

    #[test]
    fn extracts_html_data_and_file_image_sources() {
        let data_uri = nsh_core::platform::clipboard::data_uri("image/png", PNG_1X1);
        let html = format!(
            "<div><img alt=\"remote\" src=\"https://example.com/a.png\"><img src='{data_uri}'><IMG SRC=\"file:///tmp/a%20b.png\"><img src='{data_uri}'></div>"
        );
        let sources = extract_html_image_sources(&html);
        assert_eq!(
            sources,
            vec![
                HtmlImageSource::DataUri(PNG_1X1.to_vec()),
                HtmlImageSource::FileUri("file:///tmp/a%20b.png".into()),
            ]
        );
    }

    #[test]
    fn detects_file_metadata_text_without_suppressing_user_captions() {
        let paths = vec![
            PathBuf::from("/tmp/Screen Shot.png"),
            PathBuf::from("/tmp/wx_image.pic"),
        ];
        let uris = vec![
            "file:///tmp/Screen%20Shot.png".to_owned(),
            "file:///tmp/wx_image.pic".to_owned(),
        ];
        assert!(is_file_metadata_text("Screen Shot.png", &paths, &uris));
        assert!(is_file_metadata_text("/tmp/Screen Shot.png", &paths, &uris));
        assert!(is_file_metadata_text(
            "\"/tmp/Screen Shot.png\"\nfile:///tmp/wx_image.pic",
            &paths,
            &uris
        ));
        assert!(!is_file_metadata_text("帮我看看这张图", &paths, &uris));
        assert!(!is_file_metadata_text(
            "Screen Shot.png\n帮我看下报错",
            &paths,
            &uris
        ));
    }
}
