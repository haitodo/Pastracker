//! Windows Credential Manager (DPAPI user-session vault) wrapper.

pub const CRED_INGEST_TOKEN_KEY: &str = "Pastracker:Windows:IngestToken";
pub const CRED_APP_SYNC_TOKEN_KEY: &str = "Pastracker:Windows:AppSyncToken";
pub const CRED_E2EE_MASTER_KEY: &str = "Pastracker:Windows:E2eeMasterKey";
pub const CRED_CF_ANALYTICS_TOKEN_KEY: &str = "Pastracker:Windows:CfAnalyticsToken";

/// Load the E2EE master key from Windows Credential Manager (DPAPI), or auto-generate & persist
/// a fresh 256-bit `pst_e2ee_*` master key on first run so E2EE works out-of-the-box.
pub fn load_or_init_e2ee_keyring() -> Result<(String, pastracker_core::E2eeKeyring), String> {
    if let Some(existing) = load_secret(CRED_E2EE_MASTER_KEY)? {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            let ring = pastracker_core::E2eeKeyring::from_secret(trimmed)?;
            return Ok((trimmed.to_string(), ring));
        }
    }
    let fresh = pastracker_core::E2eeKeyring::generate_master_key();
    let ring = pastracker_core::E2eeKeyring::from_secret(&fresh)?;
    save_secret(CRED_E2EE_MASTER_KEY, &fresh)?;
    Ok((fresh, ring))
}

#[cfg(windows)]
pub fn save_secret(target_name: &str, secret: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    let mut target_w: Vec<u16> = OsStr::new(target_name).encode_wide().chain(Some(0)).collect();
    let mut user_w: Vec<u16> = OsStr::new("pastracker").encode_wide().chain(Some(0)).collect();
    let mut blob = secret.as_bytes().to_vec();

    let cred = CREDENTIALW {
        Flags: 0,
        Type: CRED_TYPE_GENERIC,
        TargetName: target_w.as_mut_ptr(),
        Comment: core::ptr::null_mut(),
        LastWritten: unsafe { core::mem::zeroed() },
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount: 0,
        Attributes: core::ptr::null_mut(),
        TargetAlias: core::ptr::null_mut(),
        UserName: user_w.as_mut_ptr(),
    };

    let ok = unsafe { CredWriteW(&cred, 0) };
    if ok == 0 {
        Err("CredWriteW failed".to_string())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
pub fn load_secret(target_name: &str) -> Result<Option<String>, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };

    let target_w: Vec<u16> = OsStr::new(target_name).encode_wide().chain(Some(0)).collect();
    let mut ptr: *mut CREDENTIALW = core::ptr::null_mut();
    let ok = unsafe { CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
    if ok == 0 || ptr.is_null() {
        return Ok(None);
    }
    let out = unsafe {
        let cred = &*ptr;
        if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
            None
        } else {
            let bytes = core::slice::from_raw_parts(
                cred.CredentialBlob,
                cred.CredentialBlobSize as usize,
            );
            Some(String::from_utf8_lossy(bytes).to_string())
        }
    };
    unsafe {
        CredFree(ptr as *const _);
    }
    Ok(out)
}

#[cfg(windows)]
pub fn delete_secret(target_name: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};

    let target_w: Vec<u16> = OsStr::new(target_name).encode_wide().chain(Some(0)).collect();
    let _ = unsafe { CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) };
    Ok(())
}

#[cfg(not(windows))]
pub fn save_secret(_target_name: &str, _secret: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn load_secret(_target_name: &str) -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(not(windows))]
pub fn delete_secret(_target_name: &str) -> Result<(), String> {
    Ok(())
}
