// Packed 256-colour palette + frame lookup table for custom GIF / frame sequence skies.
static const uint4 DATA[@ROWS@] = {
@TABLE@
};

uint Word(uint index)
{
    uint4 row = DATA[index >> 2];
    uint part = index & 3;
    return part == 0 ? row.x : (part == 1 ? row.y : (part == 2 ? row.z : row.w));
}

float3 FramePixel(uint frame, float x, float y)
{
    float wrappedX = x - floor(x / WIDE) * WIDE;
    uint ix = uint(clamp(wrappedX, 0.0, WIDE - 1.0));
    uint iy = uint(clamp(y, 0.0, HIGH - 1.0));
    uint at = (frame * uint(WIDE * HIGH)) + (iy * uint(WIDE)) + ix;
    uint colour = Word((Word(256 + (at >> 2)) >> ((at & 3) * 8)) & 255);
    return float3(colour & 255, (colour >> 8) & 255, (colour >> 16) & 255) / 255.0;
}

float3 Frame(uint frame, float2 uv)
{
    float2 px = float2(frac(uv.x) * (WIDE - 1.0), clamp(uv.y, 0.0, 1.0) * (HIGH - 1.0));
    float2 f = floor(px);
    float2 t = px - f;
    float3 c00 = FramePixel(frame, f.x, f.y);
    float3 c10 = FramePixel(frame, f.x + 1.0, f.y);
    float3 c01 = FramePixel(frame, f.x, f.y + 1.0);
    float3 c11 = FramePixel(frame, f.x + 1.0, f.y + 1.0);
    return lerp(lerp(c00, c10, t.x), lerp(c01, c11, t.x), t.y);
}
