#if ENV
    float clock = 0.35;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float3 swing = float3(sin(phase), cos(phase * 1.0 + 0.9), sin(phase * 2.0 + 0.4)) * (SPEED * ANIM_AMP);

    float phi = atan2(n.z, n.x);
    float u = phi / TAU;
    float e = asin(clamp(n.y, -1.0, 1.0)) / radians(TOP);

    // Rich boreal midnight sky gradient + soft glacial horizon airglow
    float up = saturate(n.y);
    float3 zenith = float3(0.006, 0.012, 0.036);
    float3 midSky = float3(0.014, 0.035, 0.088);
    float3 horizonCol = float3(0.025, 0.085, 0.145);
    float3 night = lerp(horizonCol, midSky, smoothstep(0.0, 0.26, up));
    night = lerp(night, zenith, smoothstep(0.20, 0.92, up));

    // Subtle soft atmospheric band below horizon so 360 look feels cohesive
    if (n.y < 0.0)
    {
        float below = saturate(-n.y);
        night = lerp(horizonCol * 0.72, float3(0.008, 0.015, 0.032), smoothstep(0.0, 0.45, below));
    }

    float3 light = float3(0.0, 0.0, 0.0);
    [unroll]
    for (int k = 0; k < 4; k++)
    {
        float4 shape = SHAPE[k];
        float4 a = PHASE_A[k];
        float4 b = PHASE_B[k];
        float way = (k == 1 || k == 3) ? -1.0 : 1.0;

        float foot = shape.x + (shape.y * (
            sin((TAU * u) + a.x + (way * 0.32 * swing.x))
            + (0.55 * sin((TAU * 2.0 * u) + a.y - (way * 0.65 * swing.y)))
            + (0.28 * sin((TAU * 5.0 * u) + a.z + (way * 0.95 * swing.z)))
        ));

        float above = e - foot;
        float body = exp(-max(above, 0.0) / shape.z) * saturate((above + 0.008) / 0.014);

        // Luminous ionized rays rising along curtain folds
        float rays = (0.34 * sin((TAU * 8.0 * u) + a.w + (way * 0.45 * swing.y)))
            + (0.24 * sin((TAU * 15.0 * u) + b.x - (way * 0.65 * swing.x)))
            + (0.20 * sin((TAU * 26.0 * u) + b.y + (way * 0.85 * swing.z)))
            + (0.14 * sin((TAU * 43.0 * u) + b.z - (way * 1.05 * swing.y)))
            + (0.08 * sin((TAU * 68.0 * u) + b.w + (way * 1.25 * swing.x)));

        float shimmer = 0.52 + (0.48 * sin((TAU * 3.0 * u) + (b.x * 1.4) + (way * 0.50 * swing.x)));
        float rise = saturate(above / (shape.z * 2.35));

        // Emerald lower edge -> Aqua cyan core -> Violet-magenta upper crown
        float3 lowEdge = float3(0.10, 1.00, 0.58);
        float3 midAqua = float3(0.14, 0.82, 0.94);
        float3 topViolet = float3(0.68, 0.24, 0.96);
        float3 ribbonCol = lerp(lowEdge, midAqua, smoothstep(0.0, 0.42, rise));
        ribbonCol = lerp(ribbonCol, topViolet, smoothstep(0.38, 0.95, rise));

        float coreBoost = 1.0 + (0.65 * exp(-max(above, 0.0) / 0.025));
        light += body * (0.58 + (0.42 * rays)) * shimmer * coreBoost * shape.w * ribbonCol;
    }

    light *= saturate((1.05 - e) / 0.16) * smoothstep(-0.02, 0.05, n.y);
    light = 1.0 - exp(-light * 1.48);

    // Subtle boreal airglow reflection below the horizon
    if (n.y < 0.02)
    {
        float reflMask = exp(-max(-n.y, 0.0) * 7.0);
        night += float3(0.04, 0.24, 0.20) * reflMask * 0.45;
    }

    float3 sky = (rgb * DIM) + (night * (1.0 - DIM));

#if !ENV
    // Multi-scale crisp twinkling arctic starfield
    float3 grid = n * 165.0;
    float3 box = floor(grid);
    float3 centre = box + 0.5 + ((float3(Hash3(box), Hash3(box + 7.1), Hash3(box + 13.7)) - 0.5) * 0.58);
    float size = Hash3(box + 3.3);
    float star = step(0.945, Hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.13 + (0.12 * size), length(grid - centre)));
    float twinkle = 0.78 + (0.22 * cos((size * TAU) + phase));
    float dimmed = 1.0 - (0.68 * max(light.x, max(light.y, light.z)));
    float3 starTint = lerp(float3(0.75, 0.88, 1.0), float3(1.0, 0.95, 0.85), Hash3(box + 31.1));
    sky += star * (0.35 + (0.75 * size * size)) * twinkle * dimmed * smoothstep(0.01, 0.16, n.y) * STARS * starTint;
#endif
    return sky + (light * GLOW);
