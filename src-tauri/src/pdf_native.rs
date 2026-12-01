/// Native PDF bitmap renderer abstraction prepared for `pdfium-render`
/// when compiled with `--features pdfium`.
/// Requests arrive via custom protocol `pdfpage://localhost/doc/{hash}/page/{n}`
/// and stream raw image bytes directly without Base64 JSON IPC overhead.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageUriRequest {
    pub doc_hash: String,
    pub page_num: usize,
}

pub fn parse_pdfpage_uri(uri_path: &str) -> Option<PageUriRequest> {
    // Expected path: /doc/{hash}/page/{n}
    let segments: Vec<&str> = uri_path.trim_matches('/').split('/').collect();
    if segments.len() == 4 && segments[0] == "doc" && segments[2] == "page" {
        let page_num = segments[3].parse::<usize>().ok()?;
        return Some(PageUriRequest {
            doc_hash: segments[1].to_string(),
            page_num,
        });
    }
    None
}

pub trait NativePdfRenderer: Send + Sync {
    fn render_page_rgba(&self, doc_hash: &str, page_num: usize, width_px: u32) -> Result<Vec<u8>, String>;
}

#[derive(Default)]
pub struct StubNativeRenderer;

impl NativePdfRenderer for StubNativeRenderer {
    fn render_page_rgba(&self, _doc_hash: &str, _page_num: usize, _width_px: u32) -> Result<Vec<u8>, String> {
        Err("Native pdfium feature is not enabled; frontend pdf.js worker handles rendering.".to_string())
    }
}

#[cfg(all(feature = "pdfium", not(target_os = "android")))]
pub struct DesktopPdfiumRenderer;

#[cfg(all(feature = "pdfium", not(target_os = "android")))]
impl NativePdfRenderer for DesktopPdfiumRenderer {
    fn render_page_rgba(&self, _doc_hash: &str, _page_num: usize, _width_px: u32) -> Result<Vec<u8>, String> {
        Err("Desktop pdfium renderer hook ready.".to_string())
    }
}
