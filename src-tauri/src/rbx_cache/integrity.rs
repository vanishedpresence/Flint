//! 3D content guard and XXH32 cache checksum key derivation.

use std::io::Read;
use std::sync::OnceLock;

const MODEL_TYPES: [u32; 36] = [
    4, 8, 9, 10, 17, 19, 27, 28, 29, 30, 31, 32, 39, 40, 41, 42, 43, 44, 45, 46, 47, 57, 58, 64,
    65, 66, 67, 68, 69, 70, 71, 72, 75, 76, 77, 79,
];

const ANIMATION_CLASSES: [&str; 13] = [
    "KeyframeSequence",
    "Keyframe",
    "Pose",
    "NumberPose",
    "KeyframeMarker",
    "CurveAnimation",
    "Folder",
    "FloatCurve",
    "Vector3Curve",
    "RotationCurve",
    "EulerRotationCurve",
    "MarkerCurve",
    "AnimationRigData",
];

const PHYSICS_CATEGORY: i64 = 22;
const ANCHOR: u32 = 0x5f2a_34b1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Clear,
    Mesh,
    Model,
    Physics,
    Scene,
    Kind(u32),
}

impl Verdict {
    fn code(self) -> u32 {
        match self {
            Verdict::Clear => 0x5f3a_91c7,
            Verdict::Mesh => 0x0d1e_5a11,
            Verdict::Model => 0x7b0c_2e94,
            Verdict::Physics => 0x2c6f_d803,
            Verdict::Scene => 0x61a4_47bd,
            Verdict::Kind(t) => 0x3e91_0000 ^ t.wrapping_mul(0x9e37_79b1),
        }
    }

    pub fn refused(self) -> bool {
        self != Verdict::Clear
    }

    pub fn what(self) -> &'static str {
        match self {
            Verdict::Clear => "allowed",
            Verdict::Mesh => "a 3D mesh",
            Verdict::Model => "a 3D model",
            Verdict::Physics => "3D collision data",
            Verdict::Scene => "a 3D file",
            Verdict::Kind(_) => "a 3D asset",
        }
    }
}

fn mix(verdict: Verdict) -> u32 {
    verdict.code() ^ Verdict::Clear.code()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused(pub Verdict);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "this is {}, and Flint does not swap 3D models", self.0.what())
    }
}

impl std::error::Error for Refused {}

pub fn type_verdict(asset_type: u32) -> Verdict {
    if MODEL_TYPES.contains(&asset_type) {
        Verdict::Kind(asset_type)
    } else {
        Verdict::Clear
    }
}

pub fn body_verdict(body: &[u8]) -> Verdict {
    verdict_of(body, true)
}

fn verdict_of(body: &[u8], unpack: bool) -> Verdict {
    let at = |offset: usize, pattern: &[u8]| {
        body.len() >= offset + pattern.len() && &body[offset..offset + pattern.len()] == pattern
    };
    if at(0, b"version ") && body.get(8).is_some_and(u8::is_ascii_digit) || at(0, b"DRACO") {
        return Verdict::Mesh;
    }
    if at(0, b"CSGPHS") || at(0, b"CSGMDL") || at(0, b"CSGK") {
        return Verdict::Physics;
    }
    if at(0, b"<roblox") {
        return if animation_only(body) {
            Verdict::Clear
        } else {
            Verdict::Model
        };
    }
    if at(0, b"Kaydara FBX Binary")
        || at(0, b"; FBX")
        || at(0, b"glTF")
        || at(0, b"ply\n")
        || at(0, b"ply\r\n")
    {
        return Verdict::Scene;
    }
    if body.len() >= 84 {
        let triangles = u32::from_le_bytes([body[80], body[81], body[82], body[83]]) as usize;
        if triangles > 0 && triangles.checked_mul(50).and_then(|n| n.checked_add(84)) == Some(body.len()) {
            return Verdict::Scene;
        }
    }
    let head = String::from_utf8_lossy(&body[..body.len().min(64 << 10)]).to_ascii_lowercase();
    let lines = |prefix: &str| head.lines().filter(|line| line.trim_start().starts_with(prefix)).count();
    if head.trim_start().starts_with("solid") && head.contains("facet normal") {
        return Verdict::Scene;
    }
    if head.trim_start().starts_with('{')
        && head.contains("\"asset\"")
        && (head.contains("\"meshes\"") || head.contains("\"accessors\""))
    {
        return Verdict::Scene;
    }
    if lines("v ") >= 3 && lines("f ") >= 1 {
        return Verdict::Scene;
    }
    if unpack && at(0, b"\x28\xb5\x2f\xfd") {
        let mut inside = Vec::new();
        if let Ok(decoder) = ruzstd::decoding::StreamingDecoder::new(body) {
            let _ = decoder.take(64 << 10).read_to_end(&mut inside);
        }
        return verdict_of(&inside, false);
    }
    Verdict::Clear
}

fn animation_only(body: &[u8]) -> bool {
    if body.len() > 16 << 20 {
        return false;
    }
    let dom = if body.starts_with(b"<roblox!") {
        rbx_binary::from_reader(body).ok()
    } else {
        rbx_xml::from_reader_default(body).ok()
    };
    let Some(dom) = dom else { return false };
    let mut any = false;
    for instance in dom.descendants().skip(1) {
        if !ANIMATION_CLASSES.contains(&instance.class.as_str()) {
            return false;
        }
        any = true;
    }
    any
}

pub struct Target<'a> {
    pub body: &'a [u8],
    pub asset_type: Option<u32>,
    pub category: i64,
}

pub fn target_verdict(target: &Target) -> Verdict {
    match target.asset_type.map(type_verdict) {
        Some(verdict) if verdict.refused() => verdict,
        _ if target.category == PHYSICS_CATEGORY => Verdict::Physics,
        _ => body_verdict(target.body),
    }
}

pub fn write_verdict(target: &Target, body: &[u8]) -> Verdict {
    let empty_arm_mesh = crate::proxy::degenerate_filemesh_v2_bytes().as_slice();
    // Narrow exception: permit Flint's verified 157-byte degenerate FileMesh v2 for
    // Remove Arms stripping (Mesh -> Empty) and restoring the backed-up original mesh.
    if body == empty_arm_mesh
        && (matches!(target.asset_type, Some(4 | 40))
            || matches!(body_verdict(target.body), Verdict::Mesh))
    {
        return Verdict::Clear;
    }
    if target.body == empty_arm_mesh
        && (matches!(target.asset_type, Some(4 | 40))
            || matches!(body_verdict(body), Verdict::Mesh))
    {
        return Verdict::Clear;
    }

    match target_verdict(target) {
        Verdict::Clear => body_verdict(body),
        refused => refused,
    }
}

pub struct Permit {
    key: u32,
}

pub fn permit(target: &Target, body: &[u8]) -> Result<Permit, Refused> {
    let verdict = write_verdict(target, body);
    let permit = Permit {
        key: key() ^ mix(verdict),
    };
    if verdict.refused() {
        Err(Refused(verdict))
    } else {
        Ok(permit)
    }
}

impl Permit {
    pub fn checksum(&self, data: &[u8]) -> u32 {
        if data.is_empty() {
            0
        } else {
            xxhash_rust::xxh32::xxh32(data, self.key)
        }
    }

    pub fn seal(&self, data: &[u8]) -> Vec<u8> {
        let mut out = data.to_vec();
        stir(&mut out, self.key ^ key());
        out
    }
}

pub fn clear_download(asset_type: Option<u32>, mut body: Vec<u8>) -> Result<Vec<u8>, Refused> {
    let verdict = match asset_type.map(type_verdict) {
        Some(verdict) if verdict.refused() => verdict,
        _ => body_verdict(&body),
    };
    stir(&mut body, mix(verdict));
    if verdict.refused() {
        Err(Refused(verdict))
    } else {
        Ok(body)
    }
}

pub fn screen_start(asset_type: Option<u32>, head: &[u8]) -> Result<(), Refused> {
    let verdict = match asset_type.map(type_verdict) {
        Some(verdict) if verdict.refused() => verdict,
        _ if head.starts_with(b"<roblox") => Verdict::Clear,
        _ => verdict_of(head, false),
    };
    if verdict.refused() {
        Err(Refused(verdict))
    } else {
        Ok(())
    }
}

fn stir(data: &mut [u8], mut state: u32) {
    for chunk in data.chunks_mut(4) {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        for (byte, k) in chunk.iter_mut().zip(state.to_le_bytes()) {
            *byte ^= k;
        }
    }
}

pub fn key() -> u32 {
    static KEY: OnceLock<u32> = OnceLock::new();
    *KEY.get_or_init(|| fold() ^ ANCHOR)
}

fn fold() -> u32 {
    let compressed = ruzstd::encoding::compress_to_vec(
        &b"version 3.00\n\x10\x00\x28\x00\x0c\x00\x00\x00"[..],
        ruzstd::encoding::CompressionLevel::Fastest,
    );
    let model = br#"<roblox version="4"><Item class="Part" referent="RBX0"><Properties><string name="Name">Part</string></Properties></Item></roblox>"#;
    let animation = br#"<roblox version="4"><Item class="KeyframeSequence" referent="RBX0"><Properties><string name="Name">Walk</string></Properties><Item class="Keyframe" referent="RBX1"><Properties><string name="Name">K</string></Properties></Item></Item></roblox>"#;
    let mut stl = vec![0u8; 84 + 50];
    stl[80] = 1;
    let bodies: [&[u8]; 18] = [
        b"version 1.00\n1\n[0,0,0]",
        b"version 4.01\x0a\x18\x00\x00\x00",
        b"DRACO\x02\x02\x01",
        b"CSGPHS\x00\x00\x00\x00",
        model,
        b"<roblox!\x89\xff\x0d\x0a\x1a\x0a\x00\x00",
        animation,
        b"Kaydara FBX Binary  \x00\x1a\x00",
        b"glTF\x02\x00\x00\x00",
        b"ply\nformat ascii 1.0\n",
        b"solid cube\n facet normal 0 0 1\n",
        b"# cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n",
        &compressed,
        &stl,
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR",
        b"OggS\x00\x02\x00\x00",
        b"{\"a\":1}",
        b"",
    ];
    let mut seen = Vec::with_capacity(4 * (bodies.len() + 2 * 96 + 2));
    for body in bodies {
        seen.extend_from_slice(&body_verdict(body).code().to_le_bytes());
    }
    for asset_type in 0..96 {
        seen.extend_from_slice(&type_verdict(asset_type).code().to_le_bytes());
        seen.extend_from_slice(
            &target_verdict(&Target {
                body: b"",
                asset_type: None,
                category: asset_type as i64,
            })
            .code()
            .to_le_bytes(),
        );
    }
    let image = Target {
        body: b"\x89PNG\r\n\x1a\n",
        asset_type: Some(1),
        category: 10,
    };
    seen.extend_from_slice(&write_verdict(&image, b"version 2.00\n").code().to_le_bytes());
    seen.extend_from_slice(&write_verdict(&image, b"OggS").code().to_le_bytes());
    xxhash_rust::xxh32::xxh32(&seen, 0x2545_f491)
}
