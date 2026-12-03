#if ENV
    float clock = 0.35;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float up = saturate(n.y);

    // High-contrast dark obsidian arena sky with warm crimson-amber horizon haze
    float3 zenith = float3(0.012, 0.006, 0.014);
    float3 midSky = float3(0.055, 0.012, 0.025);
    float3 horizonCol = float3(0.220, 0.035, 0.052);
    float3 col = lerp(horizonCol, midSky, smoothstep(0.0, 0.24, up));
    col = lerp(col, zenith, smoothstep(0.18, 0.80, up));

    if (n.y < 0.0)
    {
        col = lerp(horizonCol * 0.65, float3(0.012, 0.006, 0.010), smoothstep(0.0, 0.40, saturate(-n.y)));
    }

    float phi = atan2(n.z, n.x);
    float pulse = 0.78 + 0.22 * sin(phi * 2.0 + phase) * ANIM_AMP;
    float mist = Noise3(n * 4.5 + float3(0.15 * sin(phase), 0.05 * cos(phase), 0.0) * ANIM_AMP);
    float horizonGlow = exp(-abs(n.y) * 5.2) * (0.65 + 0.35 * mist) * pulse;
    col += float3(0.68, 0.11, 0.14) * horizonGlow * 0.65;

#if !ENV
    float3 grid = n * 160.0;
    float3 box = floor(grid);
    float3 centre = box + 0.5 + ((float3(Hash3(box), Hash3(box + 7.1), Hash3(box + 13.7)) - 0.5) * 0.52);
    float size = Hash3(box + 3.3);
    float star = step(0.955, Hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.13 + (0.10 * size), length(grid - centre)));
    float twinkle = 0.80 + 0.20 * cos(size * TAU + phase);
    col += star * twinkle * smoothstep(0.05, 0.35, up) * float3(1.0, 0.84, 0.86);
#endif
    return col * LEVEL;
