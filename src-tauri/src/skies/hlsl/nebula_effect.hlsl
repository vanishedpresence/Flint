#if ENV
    float clock = 0.35;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float up = saturate(n.y);

    float3 col = lerp(float3(0.018, 0.025, 0.068), float3(0.005, 0.007, 0.022), smoothstep(0.0, 0.70, up));
    if (n.y < 0.0)
    {
        col = lerp(float3(0.018, 0.025, 0.068), float3(0.006, 0.008, 0.020), smoothstep(0.0, 0.55, saturate(-n.y)));
    }

    // Tilted cosmic nebula ribbon sweeping diagonally overhead
    float3 pole = normalize(float3(0.36, 0.54, 0.76));
    float lat = asin(clamp(dot(n, pole), -1.0, 1.0));
    float ribbon = exp(-(lat * lat) / (0.28 * 0.28));

    float3 drift = float3(0.18 * sin(phase), 0.10 * cos(phase), -0.14 * sin(phase)) * ANIM_AMP;
    float gasA = Fbm3(n * 3.2 + drift);
    float gasB = Fbm3(n * 6.5 - drift * 0.6 + gasA * 1.1);
    float core = saturate((gasA * 0.8 + gasB * 0.6) - 0.32) * ribbon;

    float3 sapphire = float3(0.12, 0.38, 0.92);
    float3 amethyst = float3(0.55, 0.20, 0.88);
    float3 roseCore = float3(0.95, 0.42, 0.68);
    float3 nebCol = lerp(sapphire, amethyst, smoothstep(0.25, 0.72, gasA));
    nebCol = lerp(nebCol, roseCore, smoothstep(0.55, 0.92, gasB));

    // Dark cosmic dust filament carving contrast
    float dust = smoothstep(0.46, 0.72, gasB) * exp(-(lat * lat) / (0.09 * 0.09));
    col += nebCol * core * (1.25 - 0.65 * dust) * GLOW;

#if !ENV
    float3 g1 = n * 145.0;
    float3 b1 = floor(g1);
    float3 c1 = b1 + 0.5 + ((float3(Hash3(b1), Hash3(b1 + 5.1), Hash3(b1 + 9.7)) - 0.5) * 0.55);
    float s1 = Hash3(b1 + 2.3);
    float star1 = step(0.935 - ribbon * 0.04, Hash3(b1 + 19.3)) * (1.0 - smoothstep(0.0, 0.14 + 0.10 * s1, length(g1 - c1)));
    float tw1 = 0.78 + 0.22 * cos(s1 * TAU + phase);
    float3 sCol = lerp(float3(0.70, 0.85, 1.0), float3(1.0, 0.86, 0.94), Hash3(b1 + 41.0));
    col += star1 * (0.35 + 0.75 * s1 * s1) * tw1 * sCol;
#endif
    return col;
