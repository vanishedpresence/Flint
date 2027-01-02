static const float TAU = 6.2831853;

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
    return lerp(
        lerp(lerp(n000, n100, f.x), lerp(n010, n110, f.x), f.y),
        lerp(lerp(n001, n101, f.x), lerp(n011, n111, f.x), f.y),
        f.z
    );
}

float Fbm3(float3 p)
{
    float s = 0.0;
    float w = 0.5;
    [unroll]
    for (int i = 0; i < 4; i++)
    {
        s += w * Noise3(p);
        p = p * 2.08 + 11.7;
        w *= 0.5;
    }
    return s;
}
