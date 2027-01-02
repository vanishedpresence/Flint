//! Reads the sign-in of this PC's Roblox app, for the BCS presence check.
//! Only used when the user turns it on, and only sent to presence.roblox.com.

/// Finds the `.ROBLOSECURITY` value in Roblox's cookie text.
#[cfg_attr(not(windows), allow(dead_code))]
fn extract(text: &str) -> Option<&str> {
    let after = &text[text.find(".ROBLOSECURITY")? + ".ROBLOSECURITY".len()..];
    let value = after.trim_start_matches(|c: char| c == '=' || c.is_whitespace());
    let end = value.find(|c: char| c == ';' || c.is_whitespace()).unwrap_or(value.len());
    (end > 0).then(|| &value[..end])
}

#[cfg(windows)]
pub fn cookie() -> Option<String> {
    use base64::Engine;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let path = dirs::data_local_dir()?
        .join("Roblox")
        .join("LocalStorage")
        .join("RobloxCookies.dat");
    let file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let mut encrypted = base64::engine::general_purpose::STANDARD
        .decode(file["CookiesData"].as_str()?)
        .ok()?;

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(encrypted.len()).ok()?,
        pbData: encrypted.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: `input` points into `encrypted`; Windows allocates `output`, freed below.
    let text = unsafe {
        if CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut output,
        ) == 0
        {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let text = String::from_utf8_lossy(bytes).into_owned();
        LocalFree(output.pbData.cast());
        text
    };
    extract(&text).map(str::to_string)
}

#[cfg(not(windows))]
pub fn cookie() -> Option<String> {
    None
}
