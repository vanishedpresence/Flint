#if ENV
    float clock = 0.35;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float up = saturate(n.y);

    // Clean competitive alpine dusk gradient: deep cobalt zenith -> soft violet -> warm peach horizon
    float3 zenith = float3(0.045, 0.088, 0.220);
    float3 midSky = float3(0.185, 0.195, 0.380);
    float3 roseBand = float3(0.560, 0.320, 0.440);
    float3 warmHorizon = float3(0.860, 0.520, 0.360);

    float3 col = lerp(warmHorizon, roseBand, smoothstep(0.0, 0.14, up));
    col = lerp(col, midSky, smoothstep(0.12, 0.40, up));
    col = lerp(col, zenith, smoothstep(0.36, 0.92, up));

    if (n.y < 0.0)
    {
        col = lerp(warmHorizon * 0.70, float3(0.06, 0.075, 0.13), smoothstep(0.0, 0.35, saturate(-n.y)));
    }

    // Wispy high-altitude cirrus clouds gliding serenely
    float3 drift = float3(0.22 * sin(phase), 0.0, 0.12 * cos(phase)) * ANIM_AMP;
    float cloudMask = smoothstep(0.04, 0.24, up) * (1.0 - smoothstep(0.45, 0.85, up));
    float cirrus = smoothstep(0.48, 0.78, Fbm3(float3(n.x * 4.5, n.y * 10.0, n.z * 4.5) + drift));
    float3 cirrusLit = lerp(float3(0.75, 0.52, 0.66), float3(1.0, 0.78, 0.62), 1.0 - smoothstep(0.0, 0.35, up));
    col = lerp(col, cirrusLit, cirrus * cloudMask * 0.48);

#if !ENV
    float3 grid = n * 150.0;
    float3 box = floor(grid);
    float3 centre = box + 0.5;
    float size = Hash3(box + 3.3);
    float star = step(0.968, Hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.15, length(grid - centre)));
    col += star * 0.45 * smoothstep(0.35, 0.78, up) * float3(0.92, 0.95, 1.0);
#endif
    return col * LEVEL;
