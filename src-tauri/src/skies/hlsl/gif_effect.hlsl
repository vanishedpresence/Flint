#if ENV
    float along = 0.5;   // reflections get a crisp still frame
#else
    float along = SkyClock();
#endif
    float spot = saturate(along) * max(FRAMES - 1.0, 0.0);
    float first = min(floor(spot), max(FRAMES - 2.0, 0.0));
    float blend = saturate(spot - first);

    float2 at = float2((atan2(n.z, n.x) / 6.2831853) + 0.5, 0.5 - (asin(clamp(n.y, -1.0, 1.0)) / 3.14159265));
    float3 picture = Frame(uint(first), at);
    [branch] if (blend > 0.01 && FRAMES > 1.5)
    {
        picture = lerp(picture, Frame(uint(first) + 1, at), blend);
    }
    return picture * GLOW;
