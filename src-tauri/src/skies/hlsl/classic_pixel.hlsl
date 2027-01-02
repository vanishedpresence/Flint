// The classic sky's pixel shaders (SkyFS, SkyLinearFS, SkyRGBEFS and the rest), as Roblox
// builds them, with the effect drawn cleanly over all skybox faces.
cbuffer CB0 : register(b0) { float4 G[61]; };
Texture2D DiffuseMapTexture : register(t0);
SamplerState DiffuseMapSampler : register(s0);

// The engine's looping clock, 0 to 1: the last number of FogColor_GlobalForceFieldTime.
#define TIME (G[19].w)

struct SkyIn
{
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
    float4 colour : COLOR0;
    float3 direction : TEXCOORD1;
    float3 localDir : TEXCOORD2;
};

float3 sqr3(float3 x)
{
    return x * x;
}

float SkyClock()
{
#if !ANIMATE_SKY
    return 0.0;
#else
    return frac(TIME * ANIM_CYCLES);
#endif
}

float3 RotateSkyDir(float3 n)
{
#if HAS_ROTATION && ANIMATE_SKY
    float ang = SkyClock() * ROT_SPEED;
    float s = sin(ang);
    float c = cos(ang);
    return normalize(float3((n.x * c) - (n.z * s), n.y, (n.x * s) + (n.z * c)));
#else
    return n;
#endif
}

// Roblox adds bloom to near-white pixels, which the app's preview does not show. Roll the
// highlights off below that, keeping their colour. Brightness above 1 brings the glow back.
float3 SoftenGlow(float3 col)
{
    float knee = 0.6;
    float ceiling = min(0.78 + max(BRIGHTNESS - 1.0, 0.0) * 0.37, 1.0);
    float peak = max(col.r, max(col.g, col.b));
    if (peak <= knee)
        return col;
    float softened = knee + (ceiling - knee) * (1.0 - exp(-(peak - knee) / (ceiling - knee)));
    return col * (softened / peak);
}

float3 FinishSky(float3 col, float3 n)
{
#if HAS_HORIZON_TINT
    float horizonBand = exp(-abs(n.y) * 5.5);
    col = lerp(col, float3(HORIZON_TINT_R, HORIZON_TINT_G, HORIZON_TINT_B), horizonBand * HORIZON_TINT_MIX);
#endif
    return SoftenGlow(saturate(col * BRIGHTNESS));
}

@FUNCTIONS@

// `rgb` is the sky as it would be shown, `n` the direction this pixel looks in.
float3 Effect(float3 rgb, SkyIn i, float3 n)
{
    @EFFECT@
}

// 1 on the skybox (including rotated SkyboxOrientation cubes), 0 on sun/moon quads.
float SkyboxFace(float3 p, float3 local_p)
{
    float3 changeW = abs(ddx(p)) + abs(ddy(p));
    float flatW = min(changeW.x, min(changeW.y, changeW.z)) / max(length(p), 0.0001);
    float worldMatch = 1.0 - smoothstep(0.000015, 0.00006, flatW);

    float3 changeL = abs(ddx(local_p)) + abs(ddy(local_p));
    float flatL = min(changeL.x, min(changeL.y, changeL.z)) / max(length(local_p), 0.0001);
    float localMatch = 1.0 - smoothstep(0.000015, 0.00006, flatL);
    return max(worldMatch, localMatch);
}

float4 main(SkyIn i) : SV_Target
{
    float face = SkyboxFace(i.direction, i.localDir);
    float3 raw_n = normalize(i.direction);
    float3 n = RotateSkyDir(raw_n);
    float4 texel = DiffuseMapTexture.Sample(DiffuseMapSampler, i.uv);
#if VCOLOR
    float4 tint = i.colour;
#else
    float4 tint = float4(1.0, 1.0, 1.0, 1.0);
#endif
#if RGBE
    float a = texel.w * tint.w;
    float3 rgb = (a > 0.0) ? ((texel.xyz * tint.xyz) + 0.00196078442968428134918212890625) * exp2((floor(a * 255.0) * 0.125) - 16.0) : float3(0.0, 0.0, 0.0);
  #if LINEAR
    rgb = lerp(rgb, sqr3(FinishSky(Effect(sqrt(saturate(rgb)), i, n), n)), face);
  #else
    rgb = sqrt(saturate(rgb * G[20].y));
    rgb = lerp(rgb, FinishSky(Effect(rgb, i, n), n), face);
  #endif
    return float4(rgb, 1.0);
#else
    float4 c = texel * tint;
    float3 rgb = c.xyz * c.xyz;
  #if LINEAR
    rgb = lerp(rgb, sqr3(FinishSky(Effect(sqrt(saturate(rgb)), i, n), n)), face);
  #else
    rgb = sqrt(saturate(rgb * G[20].y));
    rgb = lerp(rgb, FinishSky(Effect(rgb, i, n), n), face);
  #endif
    float outAlpha = lerp(c.w, 1.0, face);
    return float4(rgb * outAlpha, outAlpha);
#endif
}
