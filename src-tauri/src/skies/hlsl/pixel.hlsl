cbuffer CB0 : register(b0) { float4 G[61]; };
cbuffer CB1 : register(b1) { float4 P[22]; };
Texture2D DiffuseMapTexture : register(t0);
SamplerState DiffuseMapSampler : register(s0);

// The engine's looping clock, 0 to 1: the last number of FogColor_GlobalForceFieldTime.
#define TIME (G[19].w)

struct SkyIn
{
    float4 position : SV_Position;
    float3 direction : TEXCOORD0;
    float2 uv : TEXCOORD1;
    float4 colour : TEXCOORD2;
};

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

float4 main(SkyIn i) : SV_Target
{
    float4 texel = DiffuseMapTexture.Sample(DiffuseMapSampler, i.uv);
#if RGBE
    float exponent = texel.w;
    float3 decoded = (texel.xyz + 0.00196078442968428134918212890625) * exp2((floor(exponent * 255.0) * 0.125) - 16.0);
    float4 c = float4(exponent > 0.0 ? decoded : float3(0.0, 0.0, 0.0), 1.0) * i.colour;
#else
    float4 c = texel * i.colour;
    c.xyz = c.xyz * c.xyz;
#endif
    float3 raw_n = normalize(i.direction);
    float3 n = RotateSkyDir(raw_n);
    float f = exp2(P[14].x / (0.001000000047497451305389404296875 + pow(max(raw_n.y, 9.9999997473787516355514526367188e-06), P[14].y)));
    float3 up = saturate(raw_n);
    up = up * up;
    float3 down = saturate(-raw_n);
    down = down * down;
    float fs = saturate(f);
    float3 horizon = ((P[16] * up.x) + (P[17] * down.x) + (P[18] * up.y) + (P[19] * down.y) + (P[20] * up.z) + (P[21] * down.z)).xyz * G[19].xyz
        + (G[15].xyz * (saturate(pow(float3(1.0, 1.0, 1.0) * (0.5 + (dot(raw_n, -G[16].xyz) * 0.5)), P[15].xyz) * (1.0 - f)) * P[15].w));
    float3 rgb = lerp(horizon, c.xyz, fs);
#if LINEAR
  #if HAS_EFFECT
    float3 shown = FinishSky(Effect(sqrt(saturate(rgb)), i, n), n);
    rgb = shown * shown;
  #else
    float3 shown = saturate(sqrt(saturate(rgb)));
    rgb = shown * shown;
  #endif
#else
    rgb = sqrt(saturate(rgb * G[20].y));
    rgb = FinishSky(Effect(rgb, i, n), n);
#endif
    return float4(rgb, max(1.0 - fs, step(0.5, min(texel.x, texel.w))));
}
