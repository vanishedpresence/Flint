static const uint4 DATA[@ROWS@] = {
@TABLE@
};

uint Word(uint index)
{
    uint4 row = DATA[index >> 2];
    uint part = index & 3;
    return part == 0 ? row.x : (part == 1 ? row.y : (part == 2 ? row.z : row.w));
}

float3 CubePixel(uint face, float x, float y)
{
    uint ix = uint(clamp(x, 0.0, FACE_SIZE - 1.0));
    uint iy = uint(clamp(y, 0.0, FACE_SIZE - 1.0));
    uint at = (face * uint(FACE_SIZE * FACE_SIZE)) + (iy * uint(FACE_SIZE)) + ix;
    uint colour = Word((Word(256 + (at >> 2)) >> ((at & 3) * 8)) & 255);
    return float3(colour & 255, (colour >> 8) & 255, (colour >> 16) & 255) / 255.0;
}

float3 SampleCubeFace(uint face, float2 uv)
{
    float2 px = clamp(uv, 0.0, 1.0) * (FACE_SIZE - 1.0);
    float2 f = floor(px);
    float2 t = px - f;
    float3 c00 = CubePixel(face, f.x, f.y);
    float3 c10 = CubePixel(face, f.x + 1.0, f.y);
    float3 c01 = CubePixel(face, f.x, f.y + 1.0);
    float3 c11 = CubePixel(face, f.x + 1.0, f.y + 1.0);
    return lerp(lerp(c00, c10, t.x), lerp(c01, c11, t.x), t.y);
}

// Face order: 0=ft(-Z), 1=bk(+Z), 2=rt(+X), 3=lf(-X), 4=up(+Y), 5=dn(-Y)
float3 SampleCubemap(float3 d)
{
    float3 a = abs(d);
    uint face = 0;
    float2 uv = float2(0.0, 0.0);
    if (a.x >= a.y && a.x >= a.z)
    {
        if (d.x > 0.0)
        {
            face = 2;
            uv = float2(d.z / a.x, -d.y / a.x);
        }
        else
        {
            face = 3;
            uv = float2(-d.z / a.x, -d.y / a.x);
        }
    }
    else if (a.y >= a.x && a.y >= a.z)
    {
        if (d.y > 0.0)
        {
            face = 4;
            uv = float2(d.x / a.y, -d.z / a.y);
        }
        else
        {
            face = 5;
            uv = float2(d.x / a.y, d.z / a.y);
        }
    }
    else
    {
        if (d.z < 0.0)
        {
            face = 0;
            uv = float2(d.x / a.z, -d.y / a.z);
        }
        else
        {
            face = 1;
            uv = float2(-d.x / a.z, -d.y / a.z);
        }
    }
    return SampleCubeFace(face, (uv * 0.5) + 0.5);
}
