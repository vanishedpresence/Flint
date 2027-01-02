use crate::cache;
use crate::rbx_cache;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

pub const RIVALS_PLACE_ID: &str = "17625359962";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserGeoInfo {
    pub city: String,
    pub country: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RivalsDatacenter {
    pub data_center_ids: Vec<u64>,
    pub city: String,
    pub country: String,
    pub lat: f64,
    pub lon: f64,
    pub distance_km: Option<u64>,
    pub estimated_ping_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RivalsServerInfo {
    pub server_id: String,
    pub datacenter_id: Option<u64>,
    pub city: String,
    pub country: String,
    pub region_code: Option<String>,
    pub distance_km: Option<u64>,
    pub estimated_ping_ms: Option<u64>,
    pub live_ping_ms: Option<u64>,
    pub fps: Option<f64>,
    pub playing: Option<u64>,
    pub max_players: Option<u64>,
    pub first_seen: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSearchResponse {
    pub user_geo: Option<UserGeoInfo>,
    pub datacenters: Vec<RivalsDatacenter>,
    pub servers: Vec<RivalsServerInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinServerResponse {
    pub launched: bool,
    pub uri: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReservedServerResponse {
    pub found: bool,
    pub place_id: String,
    pub job_id: Option<String>,
    pub access_code: Option<String>,
    pub last_reserved_access_code: Option<String>,
    pub is_reserved: bool,
    pub session_state: String,
    pub message: String,
    pub launched: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RivalsMetaResponse {
    pub place_id: String,
    pub universe_id: String,
    pub name: String,
    pub icon_url: Option<String>,
    pub thumbnail_url: Option<String>,
}

fn haversine_km(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 6371.0_f64;
    let d_lat = (lat2 - lat1).to_radians();
    let d_lon = (lon2 - lon1).to_radians();
    let a = (d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lon / 2.0).sin().powi(2);
    let c = 2.0 * a.sqrt().atan2((1.0 - a).max(0.0).sqrt());
    r * c
}

fn estimate_ping_ms(distance_km: f64) -> u64 {
    if !distance_km.is_finite() || distance_km < 0.0 {
        return 999;
    }
    (8.0 + distance_km * 0.0185).round().max(6.0) as u64
}

fn is_valid_server_token(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (8..=128).contains(&bytes.len())
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn is_valid_filter_text(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-' || c == '_')
}

pub fn build_rivals_uri_for_place(
    place_id: Option<&str>,
    job_id: Option<&str>,
    access_code: Option<&str>,
) -> Result<String, String> {
    let target_place = place_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 15 && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or(RIVALS_PLACE_ID);
    let mut uri = format!("roblox://experiences/start?placeId={}", target_place);
    if let Some(job) = job_id.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_valid_server_token(job) {
            return Err("Invalid server JobId token.".to_string());
        }
        uri.push_str("&gameInstanceId=");
        uri.push_str(job);
    }
    if let Some(code) = access_code.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_valid_server_token(code) {
            return Err("Invalid reserved server accessCode.".to_string());
        }
        uri.push_str("&accessCode=");
        uri.push_str(code);
    }
    Ok(uri)
}

pub fn build_rivals_uri(job_id: Option<&str>, access_code: Option<&str>) -> Result<String, String> {
    build_rivals_uri_for_place(None, job_id, access_code)
}

pub fn launch_roblox_uri(uri: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Explorer reads `=`, `,` and `&` in an unquoted link as its own options and opens
        // Documents instead. Going through Explorer keeps Roblox from running as admin.
        Command::new("explorer.exe")
            .raw_arg(format!("\"{}\"", uri.replace('"', "")))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed launching Roblox URI: {}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(uri)
            .spawn()
            .map_err(|e| format!("Failed launching Roblox URI: {}", e))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(uri)
            .spawn()
            .map_err(|e| format!("Failed launching Roblox URI: {}", e))?;
        Ok(())
    }
}

fn parse_reserved_from_logs() -> (Option<String>, Option<String>, bool, String, String) {
    let mut log_dirs: Vec<PathBuf> = Vec::new();
    if let Some(rbx) = cache::find_roblox_dir() {
        log_dirs.push(rbx.join("logs"));
    }
    if let Some(local) = dirs::data_local_dir() {
        for folder in ["Roblox", "Voidstrap", "Bloxstrap", "Fishstrap"] {
            let p = local.join(folder).join("logs");
            if !log_dirs.contains(&p) {
                log_dirs.push(p);
            }
        }
    }

    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for dir in log_dirs {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().is_some_and(|e| e == "log") {
                    if let Ok(meta) = entry.metadata() {
                        if let Ok(mtime) = meta.modified() {
                            files.push((mtime, p));
                        }
                    }
                }
            }
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut last_job_id: Option<String> = None;
    let mut last_access_code: Option<String> = None;
    let mut saw_reserved_join_type = false;
    let mut active_in_session = false;

    for (_, path) in files.into_iter().take(6) {
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let mut current_place = String::new();
        for line in content.lines() {
            if let Some(at) = line.find("! Joining game '") {
                let rest = &line[at + "! Joining game '".len()..];
                if let Some((job, tail)) = rest.split_once("' place ") {
                    let place: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if !place.is_empty() {
                        current_place = place.clone();
                    }
                    if place == RIVALS_PLACE_ID && is_valid_server_token(job) {
                        last_job_id = Some(job.to_string());
                        active_in_session = true;
                        saw_reserved_join_type = false;
                    }
                }
            }

            if line.contains("doTeleport:") && line.contains("joinScriptUrl") {
                let mentions_rivals = line.contains(&format!("placeId={}", RIVALS_PLACE_ID))
                    || line.contains(&format!("placeId%3D{}", RIVALS_PLACE_ID))
                    || current_place == RIVALS_PLACE_ID;
                if mentions_rivals {
                    if line.contains("JoinTypeId=5")
                        || line.contains("JoinTypeId%3D5")
                        || line.contains("JoinTypeId=6")
                        || line.contains("JoinTypeId%3D6")
                    {
                        saw_reserved_join_type = true;
                    }
                    for key in ["accessCode=", "accessCode%3D"] {
                        if let Some(idx) = line.find(key) {
                            let token: String = line[idx + key.len()..]
                                .chars()
                                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                                .collect();
                            if is_valid_server_token(&token) {
                                last_access_code = Some(token);
                            }
                        }
                    }
                }
            }

            for pat in ["\"accessCode\"", "\"reservedServerAccessCode\""] {
                if let Some(idx) = line.find(pat) {
                    if current_place == RIVALS_PLACE_ID || current_place.is_empty() {
                        let tail = &line[idx + pat.len()..];
                        if let Some(q1) = tail.find('"') {
                            let rest = &tail[q1 + 1..];
                            if let Some(q2) = rest.find('"') {
                                let token = &rest[..q2];
                                if is_valid_server_token(token) {
                                    last_access_code = Some(token.to_string());
                                    saw_reserved_join_type = true;
                                }
                            }
                        }
                    }
                }
            }

            if line.contains("Client:Disconnect")
                || line.contains("Disconnect from")
                || line.contains("SingleSurfaceApp::leaveGame")
                || line.contains("Shutting down")
            {
                active_in_session = false;
            }
        }
        if last_access_code.is_some() || last_job_id.is_some() {
            break;
        }
    }

    let session_state = if !active_in_session {
        "idle".to_string()
    } else if last_access_code.is_some() || saw_reserved_join_type {
        "reserved".to_string()
    } else {
        "public".to_string()
    };

    if let Some(ref code) = last_access_code {
        let msg = if session_state == "reserved" {
            format!("In Reserved RIVALS ({}) server. One-click rejoin ready.", RIVALS_PLACE_ID)
        } else {
            format!("Saved last Reserved RIVALS ({}) server code for 1-click rejoin.", RIVALS_PLACE_ID)
        };
        return (last_job_id, Some(code.clone()), true, session_state, msg);
    }
    if saw_reserved_join_type && last_job_id.is_some() {
        return (
            last_job_id,
            None,
            true,
            session_state,
            format!("Tracked private/reserved RIVALS ({}) instance in logs.", RIVALS_PLACE_ID),
        );
    }
    if let Some(ref job) = last_job_id {
        let msg = if session_state == "public" {
            format!("Currently in Public RIVALS ({}) server {}.", RIVALS_PLACE_ID, job)
        } else {
            format!("Last RIVALS ({}) session in logs was Public server {}.", RIVALS_PLACE_ID, job)
        };
        return (Some(job.clone()), None, false, session_state, msg);
    }
    (
        None,
        None,
        false,
        "idle".to_string(),
        format!("Idle — launch RIVALS ({}) to track Public or Reserved servers live.", RIVALS_PLACE_ID),
    )
}

#[tauri::command]
pub async fn search_rivals_servers(
    city: Option<String>,
    country: Option<String>,
) -> Result<ServerSearchResponse, String> {
    tokio::task::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(7))
            .user_agent("Flint/2.0 (Windows Desktop)")
            .build()
            .map_err(|e| format!("HTTP client error: {}", e))?;

        let mut user_geo: Option<UserGeoInfo> = None;
        if let Ok(resp) = client.get("https://ipinfo.io/json").send() {
            if let Ok(val) = resp.json::<Value>() {
                if let Some(loc) = val.get("loc").and_then(|v| v.as_str()) {
                    if let Some((lat_s, lon_s)) = loc.split_once(',') {
                        if let (Ok(lat), Ok(lon)) = (lat_s.parse::<f64>(), lon_s.parse::<f64>()) {
                            user_geo = Some(UserGeoInfo {
                                city: val.get("city").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                country: val.get("country").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                lat,
                                lon,
                            });
                        }
                    }
                }
            }
        }

        let mut dc_map: HashMap<String, RivalsDatacenter> = HashMap::new();
        if let Ok(resp) = client.get("https://apis.rovalra.com/v1/datacenters/list").send() {
            if let Ok(arr) = resp.json::<Vec<Value>>() {
                for item in arr {
                    let ids: Vec<u64> = item
                        .get("dataCenterIds")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_u64()).collect())
                        .unwrap_or_default();
                    let loc = item.get("location");
                    let dc_city = loc.and_then(|l| l.get("city")).and_then(|v| v.as_str()).unwrap_or("").trim();
                    let dc_country = loc.and_then(|l| l.get("country")).and_then(|v| v.as_str()).unwrap_or("").trim();
                    let ll = loc.and_then(|l| l.get("latLong")).and_then(|v| v.as_array());
                    let lat = ll
                        .and_then(|a| a.first())
                        .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
                    let lon = ll
                        .and_then(|a| a.get(1))
                        .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
                    if dc_city.is_empty() || dc_country.is_empty() || ids.is_empty() {
                        continue;
                    }
                    let (Some(lat), Some(lon)) = (lat, lon) else {
                        continue;
                    };
                    let key = format!("{}|{}", dc_city.to_ascii_lowercase(), dc_country.to_ascii_lowercase());
                    let dist = user_geo.as_ref().map(|g| haversine_km(g.lat, g.lon, lat, lon).round() as u64);
                    let ping = dist.map(|d| estimate_ping_ms(d as f64));
                    dc_map
                        .entry(key)
                        .and_modify(|e| {
                            for id in &ids {
                                if !e.data_center_ids.contains(id) {
                                    e.data_center_ids.push(*id);
                                }
                            }
                        })
                        .or_insert_with(|| RivalsDatacenter {
                            data_center_ids: ids,
                            city: dc_city.to_string(),
                            country: dc_country.to_string(),
                            lat,
                            lon,
                            distance_km: dist,
                            estimated_ping_ms: ping,
                        });
                }
            }
        }

        let mut datacenters: Vec<RivalsDatacenter> = dc_map.into_values().collect();
        datacenters.sort_by(|a, b| {
            let da = a.distance_km.unwrap_or(u64::MAX);
            let db = b.distance_km.unwrap_or(u64::MAX);
            da.cmp(&db).then_with(|| a.city.cmp(&b.city))
        });

        let mut dc_by_id: HashMap<u64, &RivalsDatacenter> = HashMap::new();
        let mut dc_by_city: HashMap<String, &RivalsDatacenter> = HashMap::new();
        for dc in &datacenters {
            dc_by_city.insert(
                format!("{}|{}", dc.city.to_ascii_lowercase(), dc.country.to_ascii_lowercase()),
                dc,
            );
            for id in &dc.data_center_ids {
                dc_by_id.insert(*id, dc);
            }
        }

        let city_filter = city.as_deref().map(str::trim).filter(|s| is_valid_filter_text(s)).map(str::to_string);
        let country_filter = country.as_deref().map(str::trim).filter(|s| is_valid_filter_text(s)).map(str::to_string);
        let has_strict_filter = city_filter.is_some() || country_filter.is_some();

        let mut rovalra_urls: Vec<String> = Vec::new();
        if has_strict_filter {
            let mut url = format!(
                "https://apis.rovalra.com/v1/servers/region?place_id={}&cursor=0",
                RIVALS_PLACE_ID
            );
            if let Some(ref c) = city_filter {
                url.push_str("&city=");
                url.push_str(&c.replace(' ', "%20"));
            }
            if let Some(ref c) = country_filter {
                url.push_str("&country=");
                url.push_str(&c.replace(' ', "%20"));
            }
            rovalra_urls.push(url);
        } else {
            let mut nearest_countries: Vec<String> = Vec::new();
            for dc in &datacenters {
                let cc = dc.country.trim().to_ascii_uppercase();
                if cc.len() == 2 && !nearest_countries.contains(&cc) {
                    nearest_countries.push(cc);
                    if nearest_countries.len() >= 5 {
                        break;
                    }
                }
            }
            if nearest_countries.is_empty() {
                nearest_countries = vec!["PL", "DE", "NL", "GB", "US"]
                    .into_iter()
                    .map(String::from)
                    .collect();
            }
            for cc in nearest_countries {
                rovalra_urls.push(format!(
                    "https://apis.rovalra.com/v1/servers/region?place_id={}&country={}&cursor=0",
                    RIVALS_PLACE_ID, cc
                ));
            }
        }

        let mut public_by_id: HashMap<String, Value> = HashMap::new();
        let pub_url = format!(
            "https://games.roblox.com/v1/games/{}/servers/Public?sortOrder=Asc&limit=100",
            RIVALS_PLACE_ID
        );
        if let Ok(resp) = client.get(&pub_url).send() {
            if let Ok(val) = resp.json::<Value>() {
                if let Some(arr) = val.get("data").and_then(|v| v.as_array()) {
                    for s in arr {
                        if let Some(id) = s.get("id").and_then(|v| v.as_str()) {
                            public_by_id.insert(id.to_string(), s.clone());
                        }
                    }
                }
            }
        }

        let mut servers: Vec<RivalsServerInfo> = Vec::new();
        let mut seen = HashSet::new();

        let mut ingest_rovalra_url = |url: &str| -> usize {
            let mut added = 0usize;
            if let Ok(resp) = client.get(url).send() {
                if let Ok(val) = resp.json::<Value>() {
                    if let Some(arr) = val.get("servers").and_then(|v| v.as_array()) {
                        for srv in arr {
                            let Some(id) = srv.get("server_id").and_then(|v| v.as_str()).map(str::trim) else {
                                continue;
                            };
                            if id.is_empty() || !seen.insert(id.to_string()) {
                                continue;
                            }
                            let dc_id = srv.get("datacenter_id").and_then(|v| v.as_u64());
                            let srv_city = srv.get("city").and_then(|v| v.as_str()).unwrap_or("");
                            let srv_country = srv.get("country").and_then(|v| v.as_str()).unwrap_or("");
                            let reg_code = srv.get("region_code").and_then(|v| v.as_str()).map(String::from);
                            let dc = dc_id.and_then(|id| dc_by_id.get(&id).copied()).or_else(|| {
                                dc_by_city
                                    .get(&format!(
                                        "{}|{}",
                                        srv_city.to_ascii_lowercase(),
                                        srv_country.to_ascii_lowercase()
                                    ))
                                    .copied()
                            });

                            let dist = match (&user_geo, dc) {
                                (Some(g), Some(d)) => {
                                    Some(haversine_km(g.lat, g.lon, d.lat, d.lon).round() as u64)
                                }
                                _ => None,
                            };
                            let est_ping = dist.map(|d| estimate_ping_ms(d as f64));
                            let pub_entry = public_by_id.get(id);

                            servers.push(RivalsServerInfo {
                                server_id: id.to_string(),
                                datacenter_id: dc_id,
                                city: if !srv_city.is_empty() {
                                    srv_city.to_string()
                                } else {
                                    dc.map(|d| d.city.clone()).unwrap_or_else(|| "Unknown".to_string())
                                },
                                country: reg_code
                                    .clone()
                                    .or_else(|| dc.map(|d| d.country.clone()))
                                    .unwrap_or_else(|| srv_country.to_string()),
                                region_code: reg_code.or_else(|| dc.map(|d| d.country.clone())),
                                distance_km: dist,
                                estimated_ping_ms: est_ping,
                                live_ping_ms: pub_entry.and_then(|p| p.get("ping")).and_then(|v| v.as_u64()),
                                fps: pub_entry.and_then(|p| p.get("fps")).and_then(|v| v.as_f64()),
                                playing: pub_entry.and_then(|p| p.get("playing")).and_then(|v| v.as_u64()),
                                max_players: pub_entry.and_then(|p| p.get("maxPlayers")).and_then(|v| v.as_u64()),
                                first_seen: srv.get("first_seen").and_then(|v| v.as_str()).map(String::from),
                            });
                            added += 1;
                        }
                    }
                }
            }
            added
        };

        let mut total_rovalra_added = 0usize;
        for url in &rovalra_urls {
            total_rovalra_added += ingest_rovalra_url(url);
        }

        // If strict city+country returned 0, retry country-wide once
        if total_rovalra_added == 0 && city_filter.is_some() {
            if let Some(ref cc) = country_filter {
                let fallback_url = format!(
                    "https://apis.rovalra.com/v1/servers/region?place_id={}&country={}&cursor=0",
                    RIVALS_PLACE_ID,
                    cc.replace(' ', "%20")
                );
                let _ = ingest_rovalra_url(&fallback_url);
            }
        }

        // Unfiltered refresh: include remaining live Roblox Public matchmaking servers
        if !has_strict_filter {
            for (id, pub_entry) in &public_by_id {
                if !seen.insert(id.clone()) {
                    continue;
                }
                servers.push(RivalsServerInfo {
                    server_id: id.clone(),
                    datacenter_id: None,
                    city: "Roblox Matchmaking".to_string(),
                    country: String::new(),
                    region_code: None,
                    distance_km: None,
                    estimated_ping_ms: None,
                    live_ping_ms: pub_entry.get("ping").and_then(|v| v.as_u64()),
                    fps: pub_entry.get("fps").and_then(|v| v.as_f64()),
                    playing: pub_entry.get("playing").and_then(|v| v.as_u64()),
                    max_players: pub_entry.get("maxPlayers").and_then(|v| v.as_u64()),
                    first_seen: None,
                });
            }
        }

        servers.sort_by(|a, b| {
            let sa = a
                .estimated_ping_ms
                .unwrap_or_else(|| a.live_ping_ms.map(|p| p + 500).unwrap_or(9999));
            let sb = b
                .estimated_ping_ms
                .unwrap_or_else(|| b.live_ping_ms.map(|p| p + 500).unwrap_or(9999));
            sa.cmp(&sb)
                .then_with(|| a.playing.unwrap_or(0).cmp(&b.playing.unwrap_or(0)))
        });

        Ok(ServerSearchResponse {
            user_geo,
            datacenters,
            servers,
        })
    })
    .await
    .map_err(|e| format!("Server search join error: {}", e))?
}

#[tauri::command]
pub async fn get_rivals_meta() -> Result<RivalsMetaResponse, String> {
    tokio::task::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("Flint/2.0 (Windows Desktop)")
            .build()
            .map_err(|e| format!("HTTP client error: {}", e))?;

        let mut universe_id = "6035872082".to_string();
        if let Ok(resp) = client
            .get(format!(
                "https://apis.roblox.com/universes/v1/places/{}/universe",
                RIVALS_PLACE_ID
            ))
            .send()
        {
            if let Ok(val) = resp.json::<Value>() {
                if let Some(uid) = val.get("universeId").and_then(|v| v.as_u64()) {
                    universe_id = uid.to_string();
                }
            }
        }

        let mut icon_url = None;
        if let Ok(resp) = client
            .get(format!(
                "https://thumbnails.roblox.com/v1/games/icons?universeIds={}&returnPolicy=PlaceHolder&size=512x512&format=Png&isCircular=false",
                universe_id
            ))
            .send()
        {
            if let Ok(val) = resp.json::<Value>() {
                icon_url = val
                    .get("data")
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.first())
                    .and_then(|item| item.get("imageUrl"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
            }
        }

        let mut thumbnail_url = None;
        if let Ok(resp) = client
            .get(format!(
                "https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds={}&countPerUniverse=1&defaults=true&size=768x432&format=Png&isCircular=false",
                universe_id
            ))
            .send()
        {
            if let Ok(val) = resp.json::<Value>() {
                thumbnail_url = val
                    .get("data")
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.first())
                    .and_then(|item| item.get("thumbnails"))
                    .and_then(|t| t.as_array())
                    .and_then(|a| a.first())
                    .and_then(|t| t.get("imageUrl"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
            }
        }

        Ok(RivalsMetaResponse {
            place_id: RIVALS_PLACE_ID.to_string(),
            universe_id,
            name: "RIVALS".to_string(),
            icon_url,
            thumbnail_url,
        })
    })
    .await
    .map_err(|e| format!("Metadata fetch error: {}", e))?
}

#[tauri::command]
pub async fn get_rivals_session_status() -> Result<ReservedServerResponse, String> {
    let (job_id, access_code, is_reserved, session_state, message) = parse_reserved_from_logs();
    Ok(ReservedServerResponse {
        found: job_id.is_some() || access_code.is_some(),
        place_id: RIVALS_PLACE_ID.to_string(),
        job_id,
        last_reserved_access_code: access_code.clone(),
        access_code,
        is_reserved,
        session_state,
        message,
        launched: false,
    })
}

#[tauri::command]
pub async fn join_rivals_server(
    job_id: Option<String>,
    access_code: Option<String>,
    close_existing: Option<bool>,
) -> Result<JoinServerResponse, String> {
    let uri = build_rivals_uri(job_id.as_deref(), access_code.as_deref())?;
    if close_existing.unwrap_or(false) {
        let _ = rbx_cache::store::close_player();
    }
    launch_roblox_uri(&uri)?;
    Ok(JoinServerResponse {
        launched: true,
        uri,
        message: format!("Launching Roblox RIVALS ({}) server...", RIVALS_PLACE_ID),
    })
}

#[tauri::command]
pub async fn rejoin_reserved_server(
    close_existing: Option<bool>,
) -> Result<ReservedServerResponse, String> {
    let (job_id, access_code, is_reserved, session_state, message) = parse_reserved_from_logs();
    if let Some(ref code) = access_code {
        let uri = build_rivals_uri(None, Some(code))?;
        if close_existing.unwrap_or(true) {
            let _ = rbx_cache::store::close_player();
        }
        launch_roblox_uri(&uri)?;
        return Ok(ReservedServerResponse {
            found: true,
            place_id: RIVALS_PLACE_ID.to_string(),
            job_id,
            last_reserved_access_code: Some(code.clone()),
            access_code: Some(code.clone()),
            is_reserved: true,
            session_state,
            message,
            launched: true,
        });
    }
    if is_reserved {
        if let Some(ref job) = job_id {
            let uri = build_rivals_uri(Some(job), None)?;
            if close_existing.unwrap_or(true) {
                let _ = rbx_cache::store::close_player();
            }
            launch_roblox_uri(&uri)?;
            return Ok(ReservedServerResponse {
                found: true,
                place_id: RIVALS_PLACE_ID.to_string(),
                job_id: Some(job.clone()),
                last_reserved_access_code: None,
                access_code: None,
                is_reserved: true,
                session_state,
                message,
                launched: true,
            });
        }
    }
    Ok(ReservedServerResponse {
        found: job_id.is_some(),
        place_id: RIVALS_PLACE_ID.to_string(),
        job_id,
        last_reserved_access_code: access_code.clone(),
        access_code,
        is_reserved,
        session_state,
        message,
        launched: false,
    })
}
