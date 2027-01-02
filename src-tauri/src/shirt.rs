//! Finds the classic shirt you wear and the image ID the game loads for it.

use std::time::Duration;

fn template_id(xml: &str) -> Option<String> {
    let after = &xml[xml.find("ShirtTemplate")?..];
    let start = after.find("id=")? + 3;
    let id: String = after[start..].chars().take_while(char::is_ascii_digit).collect();
    (!id.is_empty()).then_some(id)
}

const SHIRT_ASSET_TYPE: u64 = 11;

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .gzip(true)
        .build()
        .map_err(|e| e.to_string())
}

/// A signed-in GET. reqwest drops the cookie if Roblox redirects to another host.
fn get(url: &str, cookie: &str) -> Result<reqwest::blocking::Response, String> {
    let response = client()?
        .get(url)
        .header("Cookie", format!(".ROBLOSECURITY={cookie}"))
        .send()
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Roblox refused the lookup (HTTP {}). Sign in to the Roblox app again.",
            response.status().as_u16()
        ));
    }
    Ok(response)
}

fn worn_shirt(cookie: &str) -> Result<u64, String> {
    let me: serde_json::Value = get("https://users.roblox.com/v1/users/authenticated", cookie)?
        .json()
        .map_err(|e| e.to_string())?;
    let user = me["id"].as_u64().ok_or("Could not read your Roblox account.")?;
    let avatar: serde_json::Value = get(
        &format!("https://avatar.roblox.com/v1/users/{user}/avatar"),
        cookie,
    )?
    .json()
    .map_err(|e| e.to_string())?;
    avatar["assets"]
        .as_array()
        .and_then(|assets| {
            assets
                .iter()
                .find(|a| a["assetType"]["id"].as_u64() == Some(SHIRT_ASSET_TYPE))
        })
        .and_then(|shirt| shirt["id"].as_u64())
        .ok_or_else(|| "You are not wearing a classic shirt. Put one on and try again.".into())
}

fn resolve(asset_id: Option<u64>) -> Result<String, String> {
    let cookie = crate::roblox_login::cookie()
        .ok_or("No Roblox sign-in found. Sign in to the Roblox app first.")?;
    let asset_id = match asset_id {
        Some(id) => id,
        None => worn_shirt(&cookie)?,
    };
    let url = format!("https://assetdelivery.roblox.com/v1/asset/?id={asset_id}");
    let bytes = get(&url, &cookie)?.bytes().map_err(|e| e.to_string())?;
    if bytes.starts_with(b"\x89PNG") || bytes.starts_with(b"\xff\xd8") {
        return Ok(asset_id.to_string());
    }
    template_id(&String::from_utf8_lossy(&bytes))
        .ok_or_else(|| "That ID is not a classic shirt.".to_string())
}

/// With no ID, uses the shirt the signed-in account is wearing.
#[tauri::command]
pub async fn resolve_shirt_template(asset_id: Option<String>) -> Result<String, String> {
    let id = asset_id
        .map(|id| id.parse().map_err(|_| "Enter a shirt link or ID.".to_string()))
        .transpose()?;
    tauri::async_runtime::spawn_blocking(move || resolve(id))
        .await
        .map_err(|e| e.to_string())?
}
