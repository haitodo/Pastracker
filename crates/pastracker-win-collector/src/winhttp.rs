//! OS-native WinHTTP (Schannel TLS 1.3) client for Sans-I/O sync batches.
//! Zero bundled OpenSSL / rustls overhead.

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
    pub etag: Option<String>,
}

#[derive(Debug, Clone)]
pub struct HttpBytesResponse {
    pub status: u16,
    pub bytes: Vec<u8>,
    pub etag: Option<String>,
}

pub fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

pub fn send_https_request(
    method: &str,
    full_url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Result<HttpResponse, String> {
    let raw = send_https_request_bytes(method, full_url, headers, body.map(str::as_bytes))?;
    Ok(text_response(raw))
}

pub(crate) fn send_suspend_request(
    method: &str,
    full_url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Result<HttpResponse, String> {
    // Short per-phase timeouts, never a wait in the power notification handler.
    let raw = request_bytes(
        method,
        full_url,
        headers,
        body.map(str::as_bytes),
        [250, 350, 450, 600],
    )?;
    Ok(text_response(raw))
}

fn text_response(raw: HttpBytesResponse) -> HttpResponse {
    HttpResponse {
        status: raw.status,
        body: String::from_utf8_lossy(&raw.bytes).to_string(),
        etag: raw.etag,
    }
}

pub fn send_https_request_bytes(
    method: &str,
    full_url: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Result<HttpBytesResponse, String> {
    request_bytes(
        method,
        full_url,
        headers,
        body,
        [5_000, 8_000, 15_000, 25_000],
    )
}

#[cfg(windows)]
fn request_bytes(
    method: &str,
    full_url: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    [resolve, connect, send, receive]: [i32; 4],
) -> Result<HttpBytesResponse, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_FLAG_SECURE, WINHTTP_QUERY_ETAG, WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_QUERY_STATUS_CODE,
    };

    let trimmed = full_url.trim();
    let (is_https, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("URL must start with https:// or http://".to_string());
    };
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match host_port.split_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().unwrap_or(if is_https { 443 } else { 80 })),
        None => (host_port, if is_https { 443 } else { 80 }),
    };

    let to_wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain(Some(0)).collect() };
    let ua = to_wide("Pastracker-Windows/1.0");
    let host_w = to_wide(host);
    let method_w = to_wide(method);
    let path_w = to_wide(path);

    unsafe {
        let session = WinHttpOpen(
            ua.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            core::ptr::null(),
            core::ptr::null(),
            0,
        );
        if session.is_null() {
            return Err("WinHttpOpen failed".to_string());
        }

        // Bounded network timeouts so stalled connections never wedge background sync
        let _ = WinHttpSetTimeouts(session, resolve, connect, send, receive);

        let connect = WinHttpConnect(session, host_w.as_ptr(), port, 0);
        if connect.is_null() {
            WinHttpCloseHandle(session);
            return Err("WinHttpConnect failed".to_string());
        }

        let flags = if is_https { WINHTTP_FLAG_SECURE } else { 0 };
        let req = WinHttpOpenRequest(
            connect,
            method_w.as_ptr(),
            path_w.as_ptr(),
            core::ptr::null(),
            core::ptr::null(),
            core::ptr::null(),
            flags,
        );
        if req.is_null() {
            WinHttpCloseHandle(connect);
            WinHttpCloseHandle(session);
            return Err("WinHttpOpenRequest failed".to_string());
        }

        let header_block = headers
            .iter()
            .map(|(k, v)| format!("{k}: {v}\r\n"))
            .collect::<String>();
        let header_w = to_wide(&header_block);
        let body_bytes = body.unwrap_or(&[]);

        let sent = WinHttpSendRequest(
            req,
            if header_block.is_empty() {
                core::ptr::null()
            } else {
                header_w.as_ptr()
            },
            if header_block.is_empty() {
                0
            } else {
                (header_w.len() - 1) as u32
            },
            if body_bytes.is_empty() {
                core::ptr::null()
            } else {
                body_bytes.as_ptr() as *const _
            },
            body_bytes.len() as u32,
            body_bytes.len() as u32,
            0,
        );
        if sent == 0 || WinHttpReceiveResponse(req, core::ptr::null_mut()) == 0 {
            WinHttpCloseHandle(req);
            WinHttpCloseHandle(connect);
            WinHttpCloseHandle(session);
            return Err("WinHttpSendRequest/ReceiveResponse failed".to_string());
        }

        let mut status_code: u32 = 0;
        let mut status_size: u32 = core::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            req,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            core::ptr::null(),
            (&mut status_code as *mut u32) as *mut _,
            &mut status_size,
            core::ptr::null_mut(),
        );

        let mut etag_buf = [0u16; 256];
        let mut etag_bytes = (etag_buf.len() * core::mem::size_of::<u16>()) as u32;
        let etag = if WinHttpQueryHeaders(
            req,
            WINHTTP_QUERY_ETAG,
            core::ptr::null(),
            etag_buf.as_mut_ptr() as *mut _,
            &mut etag_bytes,
            core::ptr::null_mut(),
        ) != 0
            && etag_bytes >= 2
        {
            let u16_len = (etag_bytes as usize / 2).min(etag_buf.len());
            let s = String::from_utf16_lossy(&etag_buf[..u16_len])
                .trim_matches('\0')
                .trim()
                .to_string();
            (!s.is_empty()).then_some(s)
        } else {
            None
        };

        let mut resp_bytes = Vec::new();
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(req, &mut avail) == 0 || avail == 0 {
                break;
            }
            let mut chunk = vec![0u8; avail as usize];
            let mut read: u32 = 0;
            if WinHttpReadData(req, chunk.as_mut_ptr() as *mut _, avail, &mut read) == 0 || read == 0
            {
                break;
            }
            resp_bytes.extend_from_slice(&chunk[..read as usize]);
        }

        WinHttpCloseHandle(req);
        WinHttpCloseHandle(connect);
        WinHttpCloseHandle(session);

        Ok(HttpBytesResponse {
            status: status_code as u16,
            bytes: resp_bytes,
            etag,
        })
    }
}

#[cfg(not(windows))]
fn request_bytes(
    _method: &str,
    _full_url: &str,
    _headers: &[(&str, &str)],
    _body: Option<&[u8]>,
    _timeouts: [i32; 4],
) -> Result<HttpBytesResponse, String> {
    Err("WinHTTP only available on Windows".to_string())
}
