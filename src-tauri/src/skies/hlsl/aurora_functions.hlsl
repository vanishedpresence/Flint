static const float TAU = 6.2831853;

// 4 layered boreal ribbons: base elevation, wave amplitude, vertical reach, intensity
static const float4 SHAPE[4] = {
    float4(0.11, 0.055, 0.14, 1.05),
    float4(0.20, 0.075, 0.19, 0.85),
    float4(0.31, 0.065, 0.24, 0.65),
    float4(0.42, 0.048, 0.28, 0.42)
};

static const float4 PHASE_A[4] = {
    float4(0.7, 2.9, 5.1, 1.3),
    float4(3.8, 0.4, 2.2, 4.6),
    float4(5.6, 1.9, 3.3, 0.2),
    float4(1.4, 4.3, 0.9, 3.7)
};

static const float4 PHASE_B[4] = {
    float4(4.1, 0.9, 2.7, 5.8),
    float4(1.5, 3.6, 5.0, 0.6),
    float4(2.4, 4.9, 0.3, 3.1),
    float4(5.1, 1.2, 4.4, 2.0)
};

float Hash3(float3 p)
{
    return frac(sin(dot(p, float3(127.1, 311.7, 74.7))) * 43758.5453);
}

float Noise3(float3 p)
{
    float3 cell = floor(p);
    float3 f = frac(p);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = Hash3(cell);
    float n100 = Hash3(cell + float3(1.0, 0.0, 0.0));
    float n010 = Hash3(cell + float3(0.0, 1.0, 0.0));
    float n110 = Hash3(cell + float3(1.0, 1.0, 0.0));
    float n001 = Hash3(cell + float3(0.0, 0.0, 1.0));
    float n101 = Hash3(cell + float3(1.0, 0.0, 1.0));
    float n011 = Hash3(cell + float3(0.0, 1.0, 1.0));
    float n111 = Hash3(cell + float3(1.0, 1.0, 1.0));
    float nx00 = lerp(n000, n100, f.x);
    float nx10 = lerp(n010, n110, f.x);
    float nx01 = lerp(n001, n101, f.x);
    float nx11 = lerp(n011, n111, f.x);
    return lerp(lerp(nx00, nx10, f.y), lerp(nx01, nx11, f.y), f.z);
}
